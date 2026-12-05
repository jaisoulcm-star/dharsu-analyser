# Project Sentinel Architecture & Data Flow

Project Sentinel is an Autonomous Operations and Self-Healing Infrastructure System composed of a Next.js command console, a Fastify control plane and telemetry store, a FastAPI multi-agent AI analyzer, and Kubernetes / OpenTelemetry observability integrations.

## High-Level System Architecture

```mermaid
flowchart LR
  User["Operator / SRE Browser"] --> Dash["Next.js Console (:3000)\n16 Views & SVG Topology\nProxy: /api/[...path]"]
  Dash -->|"X-API-Key / X-Sentinel-Role"| Api["Fastify Control Plane (:4000)\nTelemetry Window, Anomaly Detector\n10 Failure Simulators, RBAC, SHA-256 Audit"]

  Workload["Microservices / Ride Demo\nOTel SDK Metrics, Logs, Heartbeats"] -->|"POST /api/telemetry/ingest"| Api
  SigNoz["SigNoz / Alerting\nOTLP Traces, Metrics & Webhooks"] -->|"POST /api/alerts/signoz"| Api
  Api <-->|"PostgreSQL Persistence"| Pg[("PostgreSQL / Memory Fallback")]

  Api -->|"POST /investigate\nPOST /eval/run\nPOST /eval/benchmark"| Analyzer["FastAPI Analyzer (:8001)\nOpenAPI /docs, 6-Agent Pipeline"]

  Analyzer -->|"REST v1beta generateContent\nGEMINI_API_KEY"| Gemini["Google Gemini\n(gemini-2.5-flash / pro)"]
  Analyzer -->|"Circuit Breaker / Fallback"| Det["Deterministic RCA\nWeighted Priors & Evidence"]
  Analyzer -->|"Bounded Recovery\n(Simulated / Sandbox / Live)"| K8s["Kubernetes / Sandbox Controller\nScale, Restart, Rollback + Policy Guard"]
  K8s -->|"Readiness & Fresh Metrics Check"| Analyzer
```

## Autonomous Self-Healing Data Flow

```mermaid
sequenceDiagram
  autonumber
  participant Sim as Workload / Simulator
  participant API as Fastify API (:4000)
  participant Ana as FastAPI Analyzer (:8001)
  participant AI as Gemini AI / Deterministic RCA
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
| 3 | `RootCauseAnalysisAgent` | Invokes Google Gemini (`v1beta` `generateContent`) with circuit-breaker retry logic and deterministic weighted fallback + prompt-injection defense. |
| 4 | `RecoveryPlanningAgent` | Maps diagnosed root cause to bounded remediation (`scale`, `restart`, `rollback`, or `none`) within CRD `RemediationPolicy` bounds. |
| 5 | `SafetyApprovalAgent` | Enforces namespace allowlists, production freeze, read-only `viewer` rejection, identifier regex, replica bounds, and `RecoveryLoopGuard`. |
| 6 | `RecoveryVerificationAgent` | Compares before vs. after availability, latency, error rate, CPU, memory, and DB errors before allowing incident closure. |

## Architecture Decisions & Trade-Offs

- **Dual Control Plane + Analyzer Separation (Fastify + FastAPI):** TypeScript/Fastify handles low-latency streaming telemetry ingestion, simulation loops, WebSocket/polling UI snapshots, RBAC, and SHA-256 audit chaining, while Python/FastAPI runs statistical MAD anomaly math, Pydantic-validated GenAI client logic, OpenAPI Swagger specs, and async evaluation/benchmarking.
- **Deterministic Offline Fallback:** External AI keys (`GEMINI_API_KEY`) remain optional; when unset or rate-limited, the circuit breaker transitions smoothly to weighted deterministic RCA and clearly flags `isGeminiGenerated: false` in both API payloads and the UI.
- **Simulation Sandbox Safety:** Controlled failure simulations never alter real infrastructure in `production` namespaces (HTTP `403` blocked) and cleanly reset the rolling 15-second SLO window on bounded heal so verification reads fresh post-recovery traffic without erasing 30-minute chart history.

