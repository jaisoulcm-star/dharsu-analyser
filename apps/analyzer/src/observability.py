"""Live Prometheus, Loki, and Tempo query client for Sentinel AI agents."""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

SAFE_LABEL_VALUE = re.compile(r"^[a-zA-Z0-9._:/-]+$")


def _safe_label(value: str, fallback: str = "") -> str:
    cleaned = value.strip()
    return cleaned if SAFE_LABEL_VALUE.fullmatch(cleaned) else fallback


def _extract_scalar(payload: dict[str, Any]) -> float | None:
    results = ((payload.get("data") or {}).get("result")) or []
    if not results:
        return None
    raw_value = results[0].get("value")
    if not isinstance(raw_value, list) or len(raw_value) < 2:
        return None
    try:
        parsed = float(raw_value[1])
    except (TypeError, ValueError):
        return None
    if parsed != parsed or parsed == float("inf") or parsed == float("-inf"):
        return None
    return parsed


@dataclass(slots=True)
class ObservabilityEvidence:
    prometheus_available: bool = False
    loki_available: bool = False
    tempo_available: bool = False
    prometheus_detail: str = "unavailable"
    loki_detail: str = "unavailable"
    tempo_detail: str = "unavailable"
    metrics: dict[str, float] = field(default_factory=dict)
    logs: list[str] = field(default_factory=list)
    trace_ids: list[str] = field(default_factory=list)
    error_traces: list[dict[str, Any]] = field(default_factory=list)

    def summary_lines(self) -> list[str]:
        lines: list[str] = []
        if self.prometheus_available and self.metrics:
            metric_bits = [f"{k}={round(v, 3)}" for k, v in self.metrics.items()]
            lines.append(f"Prometheus live metrics: {', '.join(metric_bits)}")
        else:
            lines.append(f"Prometheus status: {self.prometheus_detail}")
        if self.loki_available:
            lines.append(f"Loki logs matched: {len(self.logs)} line(s)")
        else:
            lines.append(f"Loki status: {self.loki_detail}")
        if self.tempo_available:
            lines.append(
                f"Tempo traces: {len(self.trace_ids)} trace(s), {len(self.error_traces)} with errors"
            )
        else:
            lines.append(f"Tempo status: {self.tempo_detail}")
        return lines

    def as_dict(self) -> dict[str, object]:
        return {
            "prometheus": {
                "available": self.prometheus_available,
                "detail": self.prometheus_detail,
                "metrics": self.metrics,
            },
            "loki": {
                "available": self.loki_available,
                "detail": self.loki_detail,
                "logCount": len(self.logs),
                "sampleLogs": self.logs[:10],
            },
            "tempo": {
                "available": self.tempo_available,
                "detail": self.tempo_detail,
                "traceIds": self.trace_ids[:10],
                "errorTraces": self.error_traces[:5],
            },
        }


class ObservabilityClient:
    """Async reader for real Prometheus, Loki, and Tempo backends.

    Every method reports explicit availability and never invents telemetry when a
    backend is disabled or unreachable.
    """

    def __init__(
        self,
        prometheus_url: str | None = None,
        loki_url: str | None = None,
        tempo_url: str | None = None,
        timeout: float = 3.0,
    ) -> None:
        self.prometheus_url = (prometheus_url if prometheus_url is not None else os.getenv("PROMETHEUS_URL", "")).strip().rstrip("/")
        self.loki_url = (loki_url if loki_url is not None else os.getenv("LOKI_URL", "")).strip().rstrip("/")
        self.tempo_url = (tempo_url if tempo_url is not None else os.getenv("TEMPO_URL", "")).strip().rstrip("/")
        self.timeout = timeout

    async def query_prometheus_instant(self, promql: str) -> dict[str, Any]:
        if not self.prometheus_url:
            return {"available": False, "error": "PROMETHEUS_URL not configured", "data": None}
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(f"{self.prometheus_url}/api/v1/query", params={"query": promql})
            response.raise_for_status()
            payload = response.json()
            if payload.get("status") != "success":
                return {"available": False, "error": str(payload.get("error") or "PromQL query failed"), "data": None}
            return {"available": True, "error": None, "data": payload.get("data")}
        except Exception as exc:
            return {"available": False, "error": f"Prometheus unreachable: {exc}", "data": None}

    async def query_loki_logs(
        self,
        service: str,
        namespace: str,
        *,
        limit: int = 20,
        lookback_minutes: int = 15,
    ) -> dict[str, Any]:
        if not self.loki_url:
            return {"available": False, "error": "LOKI_URL not configured", "lines": [], "traceIds": []}
        safe_ns = _safe_label(namespace, "demo")
        safe_svc = _safe_label(service)
        if not safe_svc:
            return {"available": False, "error": "Invalid service label", "lines": [], "traceIds": []}
        logql = f'{{namespace="{safe_ns}",pod=~"{safe_svc}.*"}}'
        end_ns = int(time.time() * 1_000_000_000)
        start_ns = end_ns - int(lookback_minutes * 60 * 1_000_000_000)
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.loki_url}/loki/api/v1/query_range",
                    params={
                        "query": logql,
                        "start": str(start_ns),
                        "end": str(end_ns),
                        "limit": str(max(1, min(limit, 100))),
                        "direction": "BACKWARD",
                    },
                )
            response.raise_for_status()
            payload = response.json()
            streams = ((payload.get("data") or {}).get("result")) or []
            lines: list[str] = []
            trace_ids: list[str] = []
            for stream in streams:
                for _ts, line in stream.get("values") or []:
                    text = str(line).strip()
                    if not text:
                        continue
                    lines.append(text[:400])
                    try:
                        parsed = json.loads(text)
                        tid = parsed.get("traceId") or parsed.get("trace_id")
                        if isinstance(tid, str) and tid and tid not in trace_ids:
                            trace_ids.append(tid)
                    except json.JSONDecodeError:
                        pass
            return {"available": True, "error": None, "lines": lines[:limit], "traceIds": trace_ids[:limit]}
        except Exception as exc:
            return {"available": False, "error": f"Loki unreachable: {exc}", "lines": [], "traceIds": []}

    async def query_tempo_traces(
        self,
        service: str,
        *,
        limit: int = 10,
        lookback_minutes: int = 15,
    ) -> dict[str, Any]:
        if not self.tempo_url:
            return {"available": False, "error": "TEMPO_URL not configured", "traces": [], "traceIds": []}
        safe_svc = _safe_label(service)
        if not safe_svc:
            return {"available": False, "error": "Invalid service name", "traces": [], "traceIds": []}
        end_s = int(time.time())
        start_s = end_s - int(lookback_minutes * 60)
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.tempo_url}/api/search",
                    params={
                        "tags": f"service.name={safe_svc}",
                        "start": str(start_s),
                        "end": str(end_s),
                        "limit": str(max(1, min(limit, 25))),
                    },
                )
            response.raise_for_status()
            payload = response.json()
            traces = payload.get("traces") or []
            trace_ids = [str(t.get("traceID")) for t in traces if t.get("traceID")]
            return {"available": True, "error": None, "traces": traces[:limit], "traceIds": trace_ids[:limit]}
        except Exception as exc:
            return {"available": False, "error": f"Tempo unreachable: {exc}", "traces": [], "traceIds": []}

    async def gather_incident_evidence(self, service: str, namespace: str) -> ObservabilityEvidence:
        safe_ns = _safe_label(namespace, "demo")
        safe_svc = _safe_label(service)
        evidence = ObservabilityEvidence()
        if not safe_svc:
            return evidence

        prom_queries: dict[str, str] = {
            "rps": f'sum(rate(http_requests_total{{service="{safe_svc}",namespace="{safe_ns}",route!="/health"}}[2m]))',
            "errorRatePercent": (
                f'100 * sum(rate(http_request_errors_total{{service="{safe_svc}",namespace="{safe_ns}"}}[2m])) '
                f'/ clamp_min(sum(rate(http_requests_total{{service="{safe_svc}",namespace="{safe_ns}",route!="/health"}}[2m])), 0.0001)'
            ),
            "p95LatencyMs": (
                f'1000 * histogram_quantile(0.95, sum by (le) '
                f'(rate(http_request_duration_seconds_bucket{{service="{safe_svc}",namespace="{safe_ns}",route!="/health"}}[5m])))'
            ),
            "podCpuCores": f'sum(rate(container_cpu_usage_seconds_total{{namespace="{safe_ns}",pod=~"{safe_svc}.*",container!=""}}[2m]))',
            "podMemoryMb": f'sum(container_memory_working_set_bytes{{namespace="{safe_ns}",pod=~"{safe_svc}.*",container!=""}}) / (1024 * 1024)',
            "podRestarts": f'sum(kube_pod_container_status_restarts_total{{namespace="{safe_ns}",pod=~"{safe_svc}.*"}})',
        }

        prom_coro = asyncio.gather(
            *(self.query_prometheus_instant(expr) for expr in prom_queries.values())
        )
        loki_coro = self.query_loki_logs(safe_svc, safe_ns, limit=15)
        tempo_coro = self.query_tempo_traces(safe_svc, limit=10)

        prom_results, loki_res, tempo_res = await asyncio.gather(prom_coro, loki_coro, tempo_coro)

        any_prom_ok = False
        first_prom_err: str | None = None
        for key, res in zip(prom_queries.keys(), prom_results, strict=True):
            if res.get("available"):
                any_prom_ok = True
                val = _extract_scalar(res)
                if val is not None:
                    evidence.metrics[key] = round(val, 4)
            elif first_prom_err is None and res.get("error"):
                first_prom_err = str(res["error"])

        evidence.prometheus_available = any_prom_ok
        evidence.prometheus_detail = (
            f"connected ({len(evidence.metrics)} metric(s) matched)"
            if any_prom_ok
            else (first_prom_err or "unavailable")
        )

        evidence.loki_available = bool(loki_res.get("available"))
        evidence.loki_detail = (
            f"connected ({len(loki_res.get('lines') or [])} log line(s))"
            if evidence.loki_available
            else str(loki_res.get("error") or "unavailable")
        )
        evidence.logs = list(loki_res.get("lines") or [])

        evidence.tempo_available = bool(tempo_res.get("available"))
        traces = list(tempo_res.get("traces") or [])
        evidence.trace_ids = list(dict.fromkeys([*(tempo_res.get("traceIds") or []), *(loki_res.get("traceIds") or [])]))
        evidence.error_traces = [
            {
                "traceID": t.get("traceID"),
                "rootServiceName": t.get("rootServiceName"),
                "rootTraceName": t.get("rootTraceName"),
                "durationMs": t.get("durationMs"),
            }
            for t in traces
            if int(t.get("errorCount") or 0) > 0
        ]
        evidence.tempo_detail = (
            f"connected ({len(evidence.trace_ids)} trace ID(s))"
            if evidence.tempo_available
            else str(tempo_res.get("error") or "unavailable")
        )
        return evidence

