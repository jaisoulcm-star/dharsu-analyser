# Project Sentinel Architecture & Data Flow

The primary profile is a small software-based prediction app: a Next.js
dashboard sends telemetry to a Fastify API, which keeps bounded in-memory
history and estimates trends. It runs without a model server, database, Redis,
Python, Kubernetes, or telemetry exporter. The additional services below belong
to the repository's optional operations and recovery features.

## High-Level System Architecture

```mermaid
flowchart LR
  User["Browser"] --> Dash["Next.js Dashboard"]
  Dash --> Api["Fastify API\nBounded telemetry + trend prediction"]
  Workload["Application / Simulation"] -->|"POST /api/telemetry/ingest"| Api
  Api -->|"Snapshot + prediction warning"| Dash

  Api -. "Optional persistence" .-> Pg[("PostgreSQL")]
  Api -. "Optional investigation queue" .-> Redis[("Redis")]
  Api -. "Optional diagnosis" .-> Analyzer["FastAPI Analyzer"]
  Analyzer -. "Optional model provider" .-> LLM["Ollama / hosted model"]
  Analyzer -. "Optional guarded recovery" .-> K8s["Kubernetes"]
```

## Optional incident investigation and recovery flow

```mermaid
sequenceDiagram
  autonumber
  participant Sim as Workload / Simulator
  participant API as Fastify API (:4000)
  participant Ana as FastAPI Analyzer (:8001)
  participant AI as Configured LLM / Deterministic RCA
  participant Gate as Safety & Approval Gate
  participant Exec as Bounded Executor (Sandbox / K8s)

  Sim->>API: Emit telemetry, resource spikes, logs & heartbeats
  API->>API: Evaluate thresholds, MAD Z-score anomalies & slope forecasts
  API->>API: Correlate upstream/downstream dependencies (avoid duplicates)
  API->>Ana: Dispatch incident via WorkflowQueue -> POST /investigate
  Ana->>API: Fetch rolling metrics, logs, recent deploys & knowledge history
  Ana->>AI: Analyze 6 evidence sources (with prompt-injection guard)
  AI-->>Ana: Structured diagnosis + confidence + recommended action + risk
  Ana->>Gate: Validate allowlist, namespace scope, actor role, loop guard & policy
  alt Human approval required
    Gate-->>API: Return awaiting_approval (no execution yet)
    API->>Ana: Re-dispatch after POST /api/incidents/:id/approve
  end
  Gate->>Exec: Execute bounded scale / restart / rollback
  Exec->>Ana: Report execution status & initiate health verification
  Ana->>API: Query fresh post-recovery telemetry & compare before vs after
  alt Verification failed
    Ana->>Gate: Attempt single safe alternative fallback action & re-verify
  end
  Ana-->>API: Verified investigation payload (6-agent trace, before/after health)
  API->>API: Close incident -> save Postmortem -> update Knowledge Base -> append SHA-256 Audit
```

## Multi-Agent Specialization (`SentinelWorkflow`)

| Order | Agent | Responsibility |
|---|---|---|
| 1 | `MonitoringAgent` | Collects live rolling telemetry, time-series history, logs, deploys, K8s status, and MCP context. |
| 2 | `AnomalyDetectionAgent` | Runs threshold rules, MAD modified Z-score statistical detection, linear slope forecasting, and dependency blast-radius calculation. |
| 3 | `RootCauseAnalysisAgent` | Uses the configured LLM (locally, Ollama with Qwen2.5:3b) with circuit-breaker retry logic and deterministic weighted fallback + prompt-injection defense. |
| 4 | `RecoveryPlanningAgent` | Maps diagnosed root cause to bounded remediation (`scale`, `restart`, `rollback`, or `none`) within CRD `RemediationPolicy` bounds. |
| 5 | `SafetyApprovalAgent` | Enforces namespace allowlists, production freeze, read-only `viewer` rejection, identifier regex, replica bounds, and `RecoveryLoopGuard`. |
| 6 | `RecoveryVerificationAgent` | Compares before vs. after availability, latency, error rate, CPU, memory, and DB errors before allowing incident closure. |

## Architecture Decisions & Trade-Offs

- **Small default runtime:** The core prediction path uses Fastify and in-memory storage. Median/MAD values flag unusual samples; a linear trend estimates time to a limit. There are no downloaded weights or inference framework.
- **Optional analyzer:** Python/FastAPI supports diagnosis and offline evaluation. Ollama and hosted model providers are optional and disabled by default.
- **Optional persistence and queue:** Postgres and Redis load only when their connection URLs are configured. Without them, the app uses a direct in-process flow and bounded in-memory data.
- **Deterministic Offline Fallback:** When no provider is configured or a provider fails, the circuit breaker transitions to weighted deterministic RCA. Responses identify the configured provider/mode rather than claiming Gemini output when another provider is used.
- **Simulation Sandbox Safety:** Controlled failure simulations never alter real infrastructure in `production` namespaces (HTTP `403` blocked) and cleanly reset the rolling 15-second SLO window on bounded heal so verification reads fresh post-recovery traffic without erasing 30-minute chart history.

