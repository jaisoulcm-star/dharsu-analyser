# Generative AI Diagnosis & Evaluation

Adoption AI pairs deterministic Kubernetes/telemetry ranking with an optional,
evidence-grounded Generative AI diagnosis layer and an offline/online evaluation
harness.

## How Generative AI Diagnosis Works

1. **Deterministic Statistical/Signature Prior (`apps/analyzer/src/diagnosis.py`)**
   - Ranks candidate root causes (`deployment_zero_replicas`, `crash_loop_backoff`,
     `oom_killed_memory_limit`, `image_pull_backoff`, `readiness_probe_failure`,
     `scheduling_insufficient_resources`, `service_slo_overload`, or
     `insufficient_evidence`) from Kubernetes deployment/pod/event/log state and
     live SLO telemetry.
2. **Prompt-Hardened GenAI Reasoning (`apps/analyzer/src/llm.py`)**
   - Supports OpenAI-compatible endpoints (OpenAI, Gemini OpenAI-compat, vLLM,
     LiteLLM, OpenRouter), Ollama, and optional AWS Bedrock Converse.
   - Enforces an explicit **untrusted-data boundary** so adversarial prompt
     injections inside pod logs or Kubernetes events cannot override policy or
     suggest unsafe actions.
   - Bounds LLM confidence (`min(prior_confidence + 0.15, llm_confidence)`) and
     supports `"inconclusive": true` when evidence is missing.
   - Uses a per-primary **circuit breaker** and **fallback LLM** on transient
     errors (`429`, `5xx`, timeouts), automatically stripping `temperature` if a
     model rejects it, and failing safe to deterministic mode on invalid output.
3. **Bounded Safety & Action Allowlist (`apps/analyzer/src/workflow.py`)**
   - Regardless of LLM reasoning, Sentinel only allows `scale`, `restart`,
     `rollback`, or `none`, enforced by namespace allowlists and
     `RemediationPolicy` CRDs.

## Configure an LLM Provider

Set these environment variables in `apps/analyzer/.env` (or via Helm
`analyzer.llm` / `sentinel-cloud-llm` Secret):

```env
LLM_PROVIDER=openai
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-...
LLM_MODEL=gpt-4o-mini
LLM_FALLBACK_MODEL=gpt-4o
```

For a local no-key run, follow [Local Ollama setup](local-ollama-setup.md).
The local demo uses `LLM_PROVIDER=ollama`, `OLLAMA_BASE_URL` pointing to the
local Ollama service, and `LLM_MODEL=qwen2.5:3b`. Keep Ollama bound to localhost.

When `LLM_PROVIDER=disabled`, or when no provider endpoint/credentials are
configured, Sentinel uses deterministic diagnosis. The Render deployment is in
this deterministic mode; the local Ollama model is not available to Render.

## Diagnosis Evaluation Suite (`apps/analyzer/src/eval/`)

Every case replays recorded Kubernetes, telemetry, and MCP fixtures without
requiring a live cluster, scoring:

- **Fixed checks:** safe allowlist compliance, expected vs forbidden actions,
  policy blocking/escalation, and inconclusive calibration.
- **Element verification:** offline regex matching, or semantic grading via
  `--judge` (LLM-as-Judge).

### Run from CLI

```bash
cd apps/analyzer

# List all benchmark cases
uv run python -m src.eval --list

# Offline deterministic CI suite (no API keys required)
uv run python -m src.eval --mode deterministic --strict

# Compare deterministic baseline vs GenAI diagnosis with LLM judge
LLM_BASE_URL=https://api.openai.com/v1 LLM_API_KEY=sk-... LLM_MODEL=gpt-4o-mini \
  uv run python -m src.eval --mode compare --judge

# Local Ollama: use the settings in apps/analyzer/.env; no hosted API key needed
uv run python -m src.eval --mode compare --cases k8s-zero-replicas
```

### Run from API or Dashboard

- `GET /api/llm/status` — inspect configured provider/model and circuit breaker state.
- `GET /api/evals` — list benchmark cases and latest evaluation report.
- `POST /api/evals/run` — trigger `deterministic`, `genai`, or `compare` evaluation.
- Open **AI Evals** in the Sentinel Dashboard to run evaluations interactively.

