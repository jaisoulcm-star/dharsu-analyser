# Project Sentinel API Reference

Project Sentinel intentionally splits responsibilities between two cleanly separated HTTP services:

1. **Fastify Control Plane (`@sentinel/api`, default port `4000`):** Ingestion of live telemetry/heartbeats, configurable detection thresholds, dependency correlation, controlled 10-scenario failure simulation engine, PostgreSQL/in-memory incident persistence, post-incident reports, Knowledge Base tracking, RBAC enforcement, rate limiting, and SHA-256 audit chaining.
2. **FastAPI Analyzer (`apps/analyzer`, default port `8001`):** Interactive Swagger/OpenAPI UI at `/docs`, multi-agent investigation orchestration, MAD statistical & predictive anomaly math, Google Gemini `v1beta` / deterministic RCA engine, safety/loop-guard validation, bounded recovery execution & verification, 13-case diagnosis evaluation, and live ASGI load benchmarking.

The Next.js dashboard communicates exclusively through `/api/[...path]` to the Fastify API (forwarding `x-api-key`, `x-sentinel-role`, and `x-sentinel-actor`) so AI credentials (`GEMINI_API_KEY`, `SENTINEL_ANALYZER_API_KEY`) never reach browser bundles.

---

## Authentication, RBAC & Rate Limiting Headers

When `SENTINEL_API_KEY`, `SENTINEL_API_KEYS` (comma-separated `<key>:<role>`), or `SENTINEL_AUTH_REQUIRED=true` is configured on Fastify (or `SENTINEL_ANALYZER_API_KEY` on FastAPI):

- `X-API-Key: <token>` or `Authorization: Bearer <token>`
- `X-Sentinel-Role: viewer | operator | admin` (read-only `viewer` returns HTTP `403` on sensitive mutations such as incident creation, approvals, simulations, threshold updates, evaluations, and recovery)
- `X-Sentinel-Actor: <identifier>` (recorded in the SHA-256 tamper-evident audit chain)

Sliding-window IP rate limiting (`SENTINEL_RATE_LIMIT_PER_MIN`, default `600`) returns HTTP `429` when exceeded (excluding `/health`, `/docs`, `/openapi.json`).

---

## Fastify Control Plane Endpoints (`:4000`)

| Method | Path | Min Role | Description |
|---|---|---|---|
| `GET` | `/health` | Public | API health, analyzer target URL, and persistence mode (`postgres` or `memory-fallback`). |
| `GET` | `/api/dashboard` | Viewer | Full snapshot: services, incidents, dependency map, simulations, telemetry charts, audit chain & MTTD/MTTR metrics. |
| `GET` | `/api/settings` | Viewer | Current remediation mode, allowed actions, and allowed namespaces. |
| `PATCH` | `/api/settings/remediation-mode` | Operator | Toggle `autonomous` vs `approval_required` remediation gate. |
| `GET` | `/api/settings/thresholds` | Viewer | Current SLO detection thresholds (`p95LatencyMs`, `errorRatePercent`, `cpuPercent`, `memoryPercent`, `dbErrorRatePercent`). |
| `PATCH` | `/api/settings/thresholds` | Operator | Update live SLO detection thresholds (validated with Zod + audited). |
| `POST` | `/api/telemetry/ingest` | Public/Workload | Ingest HTTP/heartbeat samples, CPU, memory, DB error rate, RPS, and log lines; auto-creates correlated incidents on anomalies/SLOs. |
| `GET` | `/api/telemetry/services/:service` | Viewer | Per-service rolling health, time series, logs, deploys, historical incidents, and simulation flag. |
| `GET` | `/api/telemetry` | Viewer | Configured SigNoz OTLP & MCP endpoints. |
| `POST` | `/api/alerts/signoz` | Webhook | Ingest external SigNoz alert webhook and dispatch workflow investigation. |
| `GET` | `/api/incidents` | Viewer | List all active and historical incidents. |
| `GET` | `/api/incidents/:id` | Viewer | Detailed incident payload including RCA, 6-agent trace, before/after health, and timeline. |
| `POST` | `/api/incidents` | Operator | Manually create an incident and enqueue automated investigation. |
| `POST` | `/api/incidents/:id/investigate` | Operator | Re-trigger investigation workflow for an existing incident. |
| `POST` | `/api/incidents/:id/approve` | Operator | Approve a pending `awaiting_approval` remediation plan and resume execution. |
| `POST` | `/api/incidents/:id/reject` | Operator | Reject a pending plan, halt execution, and record blocked postmortem. |
| `GET` | `/api/simulations` | Viewer | List all 10 supported fault profiles and currently active simulations. |
| `POST` | `/api/simulations/start` | Operator | Launch a controlled fault simulation in an authorized namespace (`production` rejected with `403`). |
| `POST` | `/api/simulations/stop` | Operator | Stop simulation timer(s) without emitting recovery traffic. |
| `POST` | `/api/simulations/reset` | Operator | Reset simulation window and emit healthy baseline telemetry. |
| `POST` | `/api/simulations/heal` | Sandbox Internal | Called by Analyzer during sandbox recovery to clear fault state and emit fresh HTTP 200 verification metrics. |
| `GET` | `/api/reports` | Viewer | List all AI/deterministic post-incident reports. |
| `GET` | `/api/reports/:incidentId` | Viewer | Retrieve post-incident report for a specific incident. |
| `GET` | `/api/audit` | Viewer | SHA-256 chain integrity result (`valid`, `checkedCount`) + audit log entries. |
| `GET` | `/api/audit/verify` | Viewer | Cryptographically verify hash-chain integrity across all audit entries. |
| `GET` | `/api/logs` | Viewer | Recent structured operational logs (`telemetry`, `recovery-sandbox`, simulator events). |
| `GET` | `/api/knowledge` | Viewer | Historical incident lessons learned and recovery success rates per service. |
| `GET` | `/api/topology` | Viewer | Service dependency graph nodes and directed edges (`protocol`). |
| `GET` | `/api/llm/status` | Viewer | Proxy Analyzer LLM configuration, active provider/model, and circuit breaker state. |
| `GET` | `/api/evals` | Viewer | Fetch evaluation test cases, latest run metrics, and benchmark status from Analyzer. |
| `POST` | `/api/evals/run` | Operator | Execute evaluation suite (`deterministic`, `genai`, or `compare`) via Analyzer. |
| `POST` | `/api/evals/benchmark` | Operator | Trigger live concurrent ASGI benchmark on Analyzer (`total_requests`, `concurrency`). |
| `GET` | `/api/evals/report/download` | Viewer | Download Markdown (`?format=markdown`) or JSON (`?format=json`) evaluation & benchmark report. |

---

## FastAPI Analyzer Endpoints (`:8001`)

Interactive OpenAPI documentation is available at `GET /docs` (Swagger UI) and `GET /openapi.json`.

| Method | Path | Min Role | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Readiness check returning `service` and configured `executionMode`. |
| `GET` | `/agent-policy` | Public | Effective safety allowlist, namespace bounds, and execution mode. |
| `GET` | `/llm/status` | Public | Configured provider (`gemini`, `openai`, `ollama`, `bedrock`, or `disabled`), model, and circuit-breaker state. |
| `GET` | `/mcp/diagnose` | Viewer | Connectivity probe to configured SigNoz MCP server tools. |
| `POST` | `/detect` | Operator | Standalone threshold, MAD statistical Z-score, predictive trend forecasting, and dependency blast-radius endpoint. |
| `POST` | `/diagnose` | Operator | Direct root-cause diagnosis endpoint invoking Gemini (`v1beta` `generateContent`) or deterministic fallback. |
| `POST` | `/investigate` | Operator | Full 6-agent investigation -> diagnosis -> planning -> safety gate -> recovery -> verification pipeline. |
| `POST` | `/recover` | Operator | Execute a validated bounded remediation action (`scale`, `restart`, `rollback`, `none`) subject to RBAC, dry-run/simulate, policy, and loop guard. |
| `POST` | `/verify` | Operator | Standalone post-recovery verification comparing Kubernetes rollout and fresh telemetry against healthy SLOs. |
| `GET` | `/eval/cases` | Public | List all 13 built-in diagnosis, safety, false-positive, and prompt-injection evaluation cases. |
| `GET` | `/eval/latest` | Public | Retrieve most recent cached evaluation and live benchmark results. |
| `POST` | `/eval/run` | Operator | Execute evaluation cases and compute diagnosis accuracy, action accuracy, FPR, FNR, token usage, cost, and RSS memory. |
| `POST` | `/eval/benchmark` | Operator | Run concurrent load test against ASGI endpoints to measure p50/p95/p99 latency, throughput RPS, CPU %, and RSS memory MB. |
| `GET` | `/eval/report/download` | Public | Generate downloadable Markdown (`?format=markdown`) or JSON (`?format=json`) methodology, results, limitations, and benchmark report. |

