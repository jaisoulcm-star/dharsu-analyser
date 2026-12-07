"""Multi-provider Generative AI client with native Google Gemini support & circuit-breaker fallback.

Supports:
- Native Google Gemini REST API (v1beta generateContent with gemini-2.5-flash /
  gemini-2.5-pro, x-goog-api-key header, system_instruction, responseMimeType).
- OpenAI-compatible endpoints (OpenAI, Gemini OpenAI-compat, vLLM, LiteLLM, OpenRouter).
- Local Ollama (/api/chat) and optional AWS Bedrock Converse.

Reliability features:
- Exponential backoff retries on transient 429 quota / 5xx / timeout responses.
- Per-primary circuit breaker routing to configured fallback model/provider.
- Never falls back on auth errors (401/403) or context-length errors.
- Automatic recovery for models that reject the ``temperature`` parameter.
- API keys are read strictly from environment variables and never exposed.
"""

from __future__ import annotations

import asyncio
import importlib
import os
import random
import re
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

import httpx

ALLOWED_LLM_HTTPS_HOSTS: set[str] = {
    "generativelanguage.googleapis.com",
    "api.prod.adaptionlabs.ai",
    "api.openai.com",
    "api.groq.com",
    "openrouter.ai",
}

FAILURE_THRESHOLD = 3
BREAKER_OPEN_SECONDS = 300.0
RETRYABLE_STATUS_CODES = {408, 409, 425, 429, 500, 502, 503, 504}
FALLBACK_STATUS_CODES = {400, 404, 429, 500, 502, 503, 504}
NOT_FALLBACK_RE = re.compile(
    r"context.?(length|window)|maximum context|too many tokens|prompt is too long|"
    r"input is too long|invalid.?api.?key|api_key_invalid|unauthori[sz]ed|\b401\b|\b403\b",
    re.IGNORECASE,
)

# Indicative USD pricing per 1M tokens (input, output) for cost telemetry estimation.
MODEL_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "gemini-2.5-flash": (0.15, 0.60),
    "gemini-2.5-pro": (1.25, 10.00),
    "gemini-2.0-flash": (0.10, 0.40),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4o": (2.50, 10.00),
}


class LLMError(Exception):
    """Base error for LLM invocation failures."""


class RetryableLLMError(LLMError):
    """Transient error eligible for retry or fallback."""

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class FatalLLMError(LLMError):
    """Non-retryable configuration, auth, or request error."""

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def estimate_cost_usd(model: str, prompt_tokens: int, completion_tokens: int) -> float:
    low = model.lower()
    for prefix, (in_rate, out_rate) in MODEL_PRICING_PER_1M.items():
        if prefix in low:
            cost = (prompt_tokens / 1_000_000.0) * in_rate + (completion_tokens / 1_000_000.0) * out_rate
            return round(cost, 6)
    return 0.0


@dataclass(slots=True)
class LLMProviderConfig:
    provider: str
    model: str
    base_url: str
    api_key: str
    temperature: float = 0.0
    max_tokens: int = 1200
    timeout_seconds: float = 30.0
    max_retries: int = 2
    region: str = "us-east-1"

    @property
    def key(self) -> str:
        return f"{self.provider}|{self.model}|{self.base_url}"

    @property
    def configured(self) -> bool:
        if self.provider == "disabled":
            return False
        if self.provider == "gemini":
            return bool(self.api_key and self.model)
        if self.provider == "ollama":
            return bool(self.base_url and self.model)
        if self.provider == "bedrock":
            return bool(self.model)
        return bool(
            self.base_url
            and self.model
            and (
                self.api_key
                or "localhost" in self.base_url
                or "127.0.0.1" in self.base_url
                or "ollama" in self.base_url
                or "vllm" in self.base_url
            )
        )

    def safe_dict(self) -> dict[str, object]:
        return {
            "provider": self.provider,
            "model": self.model,
            "baseUrl": self.base_url,
            "configured": self.configured,
            "keyPresent": bool(self.api_key),
        }


@dataclass(slots=True)
class LLMResponse:
    content: str
    provider: str
    model: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    latency_ms: int = 0
    estimated_cost_usd: float = 0.0
    fell_back_from: str | None = None
    fallback_reason: str | None = None

    @property
    def total_tokens(self) -> int:
        return self.prompt_tokens + self.completion_tokens


@dataclass(slots=True)
class _BreakerState:
    failures: int = 0
    open_until: float = 0.0
    probe_since: float = 0.0


class PrimaryCircuitBreaker:
    """In-process circuit breaker protecting primary LLM latency."""

    def __init__(self, threshold: int = FAILURE_THRESHOLD, open_seconds: float = BREAKER_OPEN_SECONDS) -> None:
        self.threshold = threshold
        self.open_seconds = open_seconds
        self._states: dict[str, _BreakerState] = {}

    def should_skip_primary(self, key: str, now: float | None = None) -> bool:
        current = time.monotonic() if now is None else now
        state = self._states.get(key)
        if not state or state.failures < self.threshold:
            return False
        if state.open_until > current:
            return True
        if state.probe_since > 0 and (current - state.probe_since) < self.open_seconds:
            return True
        state.probe_since = current
        return False

    def record_failure(self, key: str, now: float | None = None) -> None:
        current = time.monotonic() if now is None else now
        state = self._states.get(key)
        if state is None:
            state = _BreakerState()
            self._states[key] = state
        state.failures += 1
        state.probe_since = 0.0
        if state.failures >= self.threshold:
            state.open_until = current + self.open_seconds

    def record_success(self, key: str) -> None:
        self._states.pop(key, None)

    def release_probe(self, key: str) -> None:
        state = self._states.get(key)
        if state:
            state.probe_since = 0.0

    def status(self, key: str, now: float | None = None) -> dict[str, object]:
        current = time.monotonic() if now is None else now
        state = self._states.get(key)
        if not state:
            return {"state": "closed", "failures": 0}
        is_open = state.failures >= self.threshold and state.open_until > current
        return {
            "state": "open" if is_open else "half-open" if state.failures >= self.threshold else "closed",
            "failures": state.failures,
        }

    def reset(self) -> None:
        self._states.clear()


_SHARED_BREAKER = PrimaryCircuitBreaker()
_NO_TEMPERATURE_MODELS: set[str] = set()
_RUNTIME_LLM_OVERRIDE: dict[str, str] | None = None


def validate_llm_base_url(url: str) -> str:
    """Enforce HTTPS + explicit host allowlist on runtime-supplied LLM base URLs (SSRF defense)."""
    clean = url.strip().rstrip("/")
    if not clean:
        return ""
    parsed = urlparse(clean)
    host = (parsed.hostname or "").lower()
    extra = {h.strip().lower() for h in os.getenv("SENTINEL_ALLOWED_LLM_HOSTS", "").split(",") if h.strip()}
    allowed = ALLOWED_LLM_HTTPS_HOSTS | extra
    if parsed.scheme != "https" or host not in allowed:
        raise ValueError(f"Disallowed LLM baseUrl host '{host}' or non-HTTPS scheme")
    return clean


def set_runtime_llm_override(
    *,
    api_key: str | None = None,
    base_url: str | None = None,
    model: str | None = None,
    provider: str | None = None,
) -> dict[str, object]:
    """Update runtime LLM settings in process memory (validated HTTPS host allowlist)."""
    global _RUNTIME_LLM_OVERRIDE
    current = dict(_RUNTIME_LLM_OVERRIDE or {})
    if base_url is not None and base_url.strip():
        current["base_url"] = validate_llm_base_url(base_url)
    elif base_url is not None and not base_url.strip():
        current.pop("base_url", None)

    if model is not None and model.strip():
        current["model"] = model.strip()
    if provider is not None and provider.strip():
        current["provider"] = provider.strip().lower()
    if api_key is not None and api_key.strip():
        clean_key = api_key.strip()
        if len(clean_key) < 8:
            raise ValueError("API key must be at least 8 characters")
        current["api_key"] = clean_key
    elif not current.get("api_key") and not (os.getenv("LLM_API_KEY") or os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")):
        raise ValueError("API key is required when no active key is configured")

    _RUNTIME_LLM_OVERRIDE = current
    _SHARED_BREAKER.reset()
    return SentinelLLMClient().status()


def clear_runtime_llm_override() -> None:
    """Clear in-memory runtime LLM override (primarily for tests)."""
    global _RUNTIME_LLM_OVERRIDE
    _RUNTIME_LLM_OVERRIDE = None
    _SHARED_BREAKER.reset()


def _is_fallback_eligible(error: Exception) -> bool:
    message = str(error)
    if NOT_FALLBACK_RE.search(message):
        return False
    if isinstance(error, RetryableLLMError):
        return True
    status_code = getattr(error, "status_code", None)
    return status_code in FALLBACK_STATUS_CODES


def load_llm_configs_from_env() -> tuple[LLMProviderConfig, LLMProviderConfig | None]:
    override = _RUNTIME_LLM_OVERRIDE or {}
    raw_provider = str(override.get("provider") or os.getenv("LLM_PROVIDER", "auto")).strip().lower()
    base_url = str(override.get("base_url") or os.getenv("LLM_BASE_URL", "")).strip().rstrip("/")
    gemini_key = (os.getenv("GEMINI_API_KEY", "") or os.getenv("GOOGLE_API_KEY", "")).strip()
    api_key = str(override.get("api_key") or os.getenv("LLM_API_KEY", "") or gemini_key).strip()
    ollama_url = os.getenv("OLLAMA_BASE_URL", "").strip().rstrip("/")
    model = str(override.get("model") or os.getenv("LLM_MODEL", "") or os.getenv("GEMINI_MODEL", "")).strip()
    temperature = float(os.getenv("LLM_TEMPERATURE", "0.0"))
    max_tokens = int(os.getenv("LLM_MAX_TOKENS", "1200"))
    timeout_seconds = float(os.getenv("LLM_TIMEOUT_SECONDS", "30"))
    max_retries = int(os.getenv("LLM_MAX_RETRIES", "2"))
    region = os.getenv("AWS_REGION", os.getenv("BEDROCK_REGION", "us-east-1")).strip()

    if raw_provider == "auto":
        if gemini_key and not base_url:
            provider = "gemini"
        elif base_url:
            if "generativelanguage.googleapis.com" in base_url and "/openai" not in base_url:
                provider = "gemini"
            elif "11434" in base_url and not base_url.endswith("/v1"):
                provider = "ollama"
            else:
                provider = "openai"
        elif ollama_url:
            provider = "ollama"
            base_url = ollama_url
        elif api_key:
            provider = "openai"
            base_url = "https://api.openai.com/v1"
        else:
            provider = "disabled"
    else:
        provider = raw_provider

    if not base_url:
        if provider == "gemini":
            base_url = "https://generativelanguage.googleapis.com/v1beta"
        elif provider == "openai":
            base_url = "https://api.openai.com/v1"
        elif provider == "ollama":
            base_url = ollama_url or "http://localhost:11434"

    if not model:
        if provider == "gemini":
            model = "gemini-2.5-flash"
        elif provider == "ollama":
            model = "qwen2.5:7b"
        elif provider == "bedrock":
            model = "amazon.nova-pro-v1:0"
        elif provider == "openai":
            model = "gpt-4o-mini"

    primary = LLMProviderConfig(
        provider=provider,
        model=model,
        base_url=base_url,
        api_key=api_key,
        temperature=temperature,
        max_tokens=max_tokens,
        timeout_seconds=timeout_seconds,
        max_retries=max_retries,
        region=region,
    )

    fb_model = os.getenv("LLM_FALLBACK_MODEL", "").strip()
    fb_base_url = os.getenv("LLM_FALLBACK_BASE_URL", "").strip().rstrip("/") or base_url
    fb_api_key = os.getenv("LLM_FALLBACK_API_KEY", "").strip() or api_key
    fb_provider = os.getenv("LLM_FALLBACK_PROVIDER", "").strip().lower() or provider

    fallback: LLMProviderConfig | None = None
    if fb_model and fb_provider != "disabled":
        fallback = LLMProviderConfig(
            provider=fb_provider,
            model=fb_model,
            base_url=fb_base_url,
            api_key=fb_api_key,
            temperature=temperature,
            max_tokens=max_tokens,
            timeout_seconds=timeout_seconds,
            max_retries=1,
            region=region,
        )
    return primary, fallback


class SentinelLLMClient:
    """Provider-agnostic LLM client with native Gemini API & circuit-breaker fallback."""

    def __init__(
        self,
        primary: LLMProviderConfig | None = None,
        fallback: LLMProviderConfig | None = None,
        breaker: PrimaryCircuitBreaker | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        env_primary, env_fallback = load_llm_configs_from_env()
        self.primary = primary or env_primary
        self.fallback = fallback if fallback is not None else env_fallback
        self.breaker = breaker or _SHARED_BREAKER
        self.transport = transport

    @property
    def is_configured(self) -> bool:
        return self.primary.configured or (self.fallback is not None and self.fallback.configured)

    def status(self) -> dict[str, object]:
        return {
            "enabled": self.is_configured,
            "primary": self.primary.safe_dict(),
            "fallback": self.fallback.safe_dict() if self.fallback else None,
            "circuitBreaker": self.breaker.status(self.primary.key),
        }

    async def complete(
        self,
        messages: list[dict[str, str]],
        *,
        model: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        json_mode: bool = True,
        no_fallback: bool = False,
    ) -> LLMResponse:
        if not self.primary.configured and not (self.fallback and self.fallback.configured):
            raise FatalLLMError("No LLM provider is configured.")

        target_primary = (
            LLMProviderConfig(
                provider=self.primary.provider,
                model=model,
                base_url=self.primary.base_url,
                api_key=self.primary.api_key,
                temperature=self.primary.temperature if temperature is None else temperature,
                max_tokens=self.primary.max_tokens if max_tokens is None else max_tokens,
                timeout_seconds=self.primary.timeout_seconds,
                max_retries=self.primary.max_retries,
                region=self.primary.region,
            )
            if model
            else self.primary
        )

        if (
            not no_fallback
            and self.fallback
            and self.fallback.configured
            and target_primary.configured
            and self.breaker.should_skip_primary(target_primary.key)
        ):
            fb_res = await self._invoke_with_retries(
                self.fallback, messages, temperature=temperature, max_tokens=max_tokens, json_mode=json_mode
            )
            fb_res.fell_back_from = f"{target_primary.provider}/{target_primary.model}"
            fb_res.fallback_reason = "primary skipped: circuit breaker open"
            return fb_res

        if not target_primary.configured and self.fallback and self.fallback.configured:
            return await self._invoke_with_retries(
                self.fallback, messages, temperature=temperature, max_tokens=max_tokens, json_mode=json_mode
            )

        try:
            response = await self._invoke_with_retries(
                target_primary, messages, temperature=temperature, max_tokens=max_tokens, json_mode=json_mode
            )
            self.breaker.record_success(target_primary.key)
            return response
        except Exception as exc:
            if no_fallback or not self.fallback or not self.fallback.configured or not _is_fallback_eligible(exc):
                self.breaker.release_probe(target_primary.key)
                raise
            self.breaker.record_failure(target_primary.key)
            reason = str(exc).replace("\n", " ")[:180]
            fb_res = await self._invoke_with_retries(
                self.fallback, messages, temperature=temperature, max_tokens=max_tokens, json_mode=json_mode
            )
            fb_res.fell_back_from = f"{target_primary.provider}/{target_primary.model}"
            fb_res.fallback_reason = reason
            return fb_res

    async def _invoke_with_retries(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int | None,
        json_mode: bool,
    ) -> LLMResponse:
        attempts = max(1, cfg.max_retries + 1)
        last_exc: Exception | None = None
        for attempt in range(attempts):
            try:
                return await self._invoke_with_temperature_guard(
                    cfg, messages, temperature=temperature, max_tokens=max_tokens, json_mode=json_mode
                )
            except RetryableLLMError as exc:
                last_exc = exc
                if attempt + 1 >= attempts:
                    raise
                delay = min(4.0, 0.25 * (2**attempt) + random.uniform(0.0, 0.15))
                if self.transport is not None:
                    delay = 0.01  # Fast deterministic retries under unit tests
                await asyncio.sleep(delay)
        assert last_exc is not None
        raise last_exc

    async def _invoke_with_temperature_guard(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int | None,
        json_mode: bool,
    ) -> LLMResponse:
        model_id = f"{cfg.provider}/{cfg.model}"
        temp_val = cfg.temperature if temperature is None else temperature
        include_temp = model_id not in _NO_TEMPERATURE_MODELS
        try:
            return await self._invoke_once(
                cfg,
                messages,
                temperature=temp_val if include_temp else None,
                max_tokens=cfg.max_tokens if max_tokens is None else max_tokens,
                json_mode=json_mode,
            )
        except FatalLLMError as exc:
            if include_temp and exc.status_code in {400, 500} and "temperature" in str(exc).lower():
                _NO_TEMPERATURE_MODELS.add(model_id)
                return await self._invoke_once(
                    cfg,
                    messages,
                    temperature=None,
                    max_tokens=cfg.max_tokens if max_tokens is None else max_tokens,
                    json_mode=json_mode,
                )
            raise

    async def _invoke_once(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int,
        json_mode: bool,
    ) -> LLMResponse:
        started = time.perf_counter()
        if cfg.provider == "gemini":
            return await self._invoke_gemini(
                cfg, messages, temperature=temperature, max_tokens=max_tokens, json_mode=json_mode, started=started
            )
        if cfg.provider == "ollama":
            return await self._invoke_ollama(cfg, messages, temperature=temperature, max_tokens=max_tokens, started=started)
        if cfg.provider == "bedrock":
            return await self._invoke_bedrock(cfg, messages, temperature=temperature, max_tokens=max_tokens, started=started)
        return await self._invoke_openai_compatible(cfg, messages, temperature=temperature, max_tokens=max_tokens, started=started)

    async def _invoke_gemini(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int,
        json_mode: bool,
        started: float,
    ) -> LLMResponse:
        model_path = cfg.model if cfg.model.startswith("models/") else f"models/{cfg.model}"
        endpoint = f"{cfg.base_url.rstrip('/')}/{model_path}:generateContent"
        headers = {
            "content-type": "application/json",
            "x-goog-api-key": cfg.api_key,
        }
        system_parts = [{"text": m["content"]} for m in messages if m["role"] == "system" and m.get("content")]
        contents = [
            {
                "role": "model" if m["role"] == "assistant" else "user",
                "parts": [{"text": m["content"]}],
            }
            for m in messages
            if m["role"] != "system"
        ]
        gen_config: dict[str, Any] = {"maxOutputTokens": max_tokens}
        if temperature is not None:
            gen_config["temperature"] = temperature
        if json_mode:
            gen_config["responseMimeType"] = "application/json"

        payload: dict[str, Any] = {
            "contents": contents,
            "generationConfig": gen_config,
        }
        if system_parts:
            payload["system_instruction"] = {"parts": system_parts}

        try:
            async with httpx.AsyncClient(timeout=cfg.timeout_seconds, transport=self.transport) as client:
                response = await client.post(endpoint, headers=headers, json=payload)
        except (httpx.TimeoutException, httpx.ConnectError, httpx.NetworkError) as exc:
            raise RetryableLLMError(f"Gemini network error: {exc}") from exc

        if response.status_code >= 400:
            detail = _extract_error_detail(response)
            if response.status_code in RETRYABLE_STATUS_CODES:
                raise RetryableLLMError(f"Gemini returned {response.status_code}: {detail}", response.status_code)
            raise FatalLLMError(f"Gemini returned {response.status_code}: {detail}", response.status_code)

        try:
            body = response.json()
        except ValueError as exc:
            raise RetryableLLMError("Gemini returned non-JSON response") from exc

        candidates = body.get("candidates") or []
        if not candidates:
            raise FatalLLMError("Gemini returned no candidates")
        parts = ((candidates[0].get("content") or {}).get("parts") or [])
        text = "".join(str(p.get("text") or "") for p in parts).strip()
        usage = body.get("usageMetadata") or {}
        prompt_tokens = int(usage.get("promptTokenCount") or 0)
        completion_tokens = int(usage.get("candidatesTokenCount") or 0)
        return LLMResponse(
            content=text,
            provider="gemini",
            model=str(body.get("modelVersion") or cfg.model),
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=int((time.perf_counter() - started) * 1000),
            estimated_cost_usd=estimate_cost_usd(cfg.model, prompt_tokens, completion_tokens),
        )

    async def _invoke_openai_compatible(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int,
        started: float,
    ) -> LLMResponse:
        endpoint = f"{cfg.base_url}/chat/completions"
        headers: dict[str, str] = {"content-type": "application/json"}
        if cfg.api_key:
            headers["authorization"] = f"Bearer {cfg.api_key}"
        payload: dict[str, Any] = {
            "model": cfg.model,
            "messages": messages,
            "max_tokens": max_tokens,
        }
        if temperature is not None:
            payload["temperature"] = temperature

        try:
            async with httpx.AsyncClient(timeout=cfg.timeout_seconds, transport=self.transport) as client:
                response = await client.post(endpoint, headers=headers, json=payload)
        except (httpx.TimeoutException, httpx.ConnectError, httpx.NetworkError) as exc:
            raise RetryableLLMError(f"LLM network error ({cfg.provider}): {exc}") from exc

        if response.status_code >= 400:
            detail = _extract_error_detail(response)
            if response.status_code in RETRYABLE_STATUS_CODES:
                raise RetryableLLMError(f"Provider returned {response.status_code}: {detail}", response.status_code)
            raise FatalLLMError(f"Provider returned {response.status_code}: {detail}", response.status_code)

        try:
            body = response.json()
        except ValueError as exc:
            raise RetryableLLMError("Provider returned non-JSON response") from exc

        choices = body.get("choices") or []
        if not choices:
            raise FatalLLMError("Provider returned no choices")
        content = str((choices[0].get("message") or {}).get("content") or "").strip()
        usage = body.get("usage") or {}
        prompt_tokens = int(usage.get("prompt_tokens") or 0)
        completion_tokens = int(usage.get("completion_tokens") or 0)
        model_name = str(body.get("model") or cfg.model)
        return LLMResponse(
            content=content,
            provider=cfg.provider,
            model=model_name,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=int((time.perf_counter() - started) * 1000),
            estimated_cost_usd=estimate_cost_usd(model_name, prompt_tokens, completion_tokens),
        )

    async def _invoke_ollama(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int,
        started: float,
    ) -> LLMResponse:
        endpoint = f"{cfg.base_url}/api/chat"
        payload: dict[str, Any] = {
            "model": cfg.model,
            "messages": messages,
            "stream": False,
            "options": {"num_predict": max_tokens},
        }
        if temperature is not None:
            payload["options"]["temperature"] = temperature

        try:
            async with httpx.AsyncClient(timeout=cfg.timeout_seconds, transport=self.transport) as client:
                response = await client.post(endpoint, json=payload)
        except (httpx.TimeoutException, httpx.ConnectError, httpx.NetworkError) as exc:
            raise RetryableLLMError(f"Ollama network error: {exc}") from exc

        if response.status_code >= 400:
            detail = _extract_error_detail(response)
            if response.status_code in RETRYABLE_STATUS_CODES:
                raise RetryableLLMError(f"Ollama returned {response.status_code}: {detail}", response.status_code)
            raise FatalLLMError(f"Ollama returned {response.status_code}: {detail}", response.status_code)

        body = response.json()
        content = str((body.get("message") or {}).get("content") or body.get("response") or "").strip()
        return LLMResponse(
            content=content,
            provider="ollama",
            model=str(body.get("model") or cfg.model),
            prompt_tokens=int(body.get("prompt_eval_count") or 0),
            completion_tokens=int(body.get("eval_count") or 0),
            latency_ms=int((time.perf_counter() - started) * 1000),
        )

    async def _invoke_bedrock(
        self,
        cfg: LLMProviderConfig,
        messages: list[dict[str, str]],
        *,
        temperature: float | None,
        max_tokens: int,
        started: float,
    ) -> LLMResponse:
        try:
            boto3 = importlib.import_module("boto3")
        except ImportError as exc:
            raise FatalLLMError("boto3 is not installed; install boto3 for LLM_PROVIDER=bedrock") from exc

        system_prompts = [{"text": msg["content"]} for msg in messages if msg["role"] == "system"]
        chat_messages = [
            {"role": "user" if msg["role"] != "assistant" else "assistant", "content": [{"text": msg["content"]}]}
            for msg in messages
            if msg["role"] != "system"
        ]
        inference_config: dict[str, Any] = {"maxTokens": max_tokens}
        if temperature is not None:
            inference_config["temperature"] = temperature

        def _call() -> dict[str, Any]:
            client = boto3.client("bedrock-runtime", region_name=cfg.region)
            kwargs: dict[str, Any] = {
                "modelId": cfg.model,
                "messages": chat_messages,
                "inferenceConfig": inference_config,
            }
            if system_prompts:
                kwargs["system"] = system_prompts
            return client.converse(**kwargs)

        try:
            raw = await asyncio.to_thread(_call)
        except Exception as exc:
            raise RetryableLLMError(f"Bedrock invocation failed: {exc}") from exc

        content_blocks = ((raw.get("output") or {}).get("message") or {}).get("content") or []
        text = "".join(str(block.get("text") or "") for block in content_blocks).strip()
        usage = raw.get("usage") or {}
        return LLMResponse(
            content=text,
            provider="bedrock",
            model=cfg.model,
            prompt_tokens=int(usage.get("inputTokens") or 0),
            completion_tokens=int(usage.get("outputTokens") or 0),
            latency_ms=int((time.perf_counter() - started) * 1000),
        )


def _extract_error_detail(response: httpx.Response) -> str:
    try:
        raw = response.json()
        if isinstance(raw, list) and raw:
            raw = raw[0]
        if isinstance(raw, dict):
            err = raw.get("error")
            if isinstance(err, dict) and err.get("message"):
                return str(err["message"])[:300]
            if err:
                return str(err)[:300]
            if raw.get("message"):
                return str(raw["message"])[:300]
        return response.text[:300]
    except ValueError:
        return response.text[:300]
