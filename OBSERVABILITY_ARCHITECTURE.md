# Project Sentinel — Observability Architecture

## 1. Signal Architecture Overview

Project Sentinel uses an integrated open-source observability stack running in the dedicated `monitoring` Kubernetes namespace alongside Sentinel's control plane (`sentinel-system`) and workload namespace (`demo`). Every signal preserves fail-open semantics: an outage in Prometheus, Loki, Tempo, or the OpenTelemetry Collector never blocks application requests or Sentinel's Kubernetes self-healing workflow.

```text
+-----------------------------------------------------------------------------------+
|                                  demo Namespace                                   |
|  ride-gateway ──(W3C traceparent)──▶ driver-service / pricing-service / payment   |
|     │ /metrics (:8080)      │ stdout JSON (+traceId)         │ OTLP HTTP (:4318)  |
+─────┼───────────────────────┼────────────────────────────────┼────────────────────+
      │                       │                                │
      ▼                       ▼                                ▼
+-------------+       +---------------+                +-------------------+
| Prometheus  |       | Grafana Alloy |                | OTel Collector    |
| (:9090)     |◀──────| (K8s pods/log |                | (:4317 / :4318)   |
|             |       |  API tailing) |                |   ├─▶ :8889 Prom  |
|             |       +───────┬───────+                |   └─▶ :4317 Tempo |
|  Scrapes:   |               │ Push                   +─────────┬─────────+
|  - kubelet  |               ▼                                  ▼
|  - cAdvisor |       +---------------+                +-------------------+
|  - KSM      |       |     Loki      |◀─TraceID Link─▶|       Tempo       |
|  - sentinel |       |    (:3100)    |                |      (:3200)      |
|  - demo     |       +───────────────+                +-------------------+
+──────┬──────+               ▲                                  ▲
       │ Alert Rules          │         Datasources              │
       ▼                      └──────────────┬───────────────────┘
+-------------+                              │
|Alertmanager |──Webhook POST───────────────▶├───▶ Grafana (:3000 / NodePort 30300)
|  (:9093)    | /api/alerts/prometheus       │
+-------------+                              ▼
                               +---------------------------+
                               | Sentinel Control Plane    |
                               | (sentinel-system)         |
                               | - Fastify API (:4000)     |
                               | - FastAPI Analyzer (:8001)|
                               | - Next.js Console (:3000) |
                               +---------------------------+
```

## 2. Components & Responsibilities

### Metrics — Prometheus + `kube-state-metrics` + cAdvisor/kubelet
- **Scrape Targets (`charts/sentinel-ai/templates/observability/20-prometheus.yaml`)**:
  - `kubernetes-nodes-cadvisor` and `kubernetes-nodes-kubelet`: scraped over `kubernetes.default.svc:443/api/v1/nodes/<node>/proxy/metrics/cadvisor` using a read-only ServiceAccount bearer token (`insecure_skip_verify: true`), capturing container CPU, working set memory, filesystem usage, and network Rx/Tx without privileged daemonsets.
  - `kube-state-metrics` (`:8080`): tracks Deployment desired vs. available replicas, pod phases, container restart counts, and node capacity/allocatable resources.
  - `sentinel-api` (`sentinel-system:4000/metrics`) and `sentinel-analyzer` (`sentinel-system:8001/metrics`): expose request counters, error counters, latency histograms, incident lifecycle gauges (`sentinel_incidents_by_status`, `sentinel_incidents_by_severity`), safety rejections (`sentinel_safety_rejected_total`), and agent stage counters.
  - `kubernetes-pods` (`demo`, `sentinel-system`): discovers pods annotated with `prometheus.io/scrape: "true"`, scraping `/metrics` on `ride-gateway`, `driver-service`, `pricing-service`, and `payment-service` (`http_requests_total`, `http_request_errors_total`, `http_request_duration_seconds`, `service_up`).
  - `otel-collector` (`:8888`, `:8889`), `loki` (`:3100`), `tempo` (`:3200`).
- **Alerting & Feedback Loop (`25-alertmanager.yaml`)**:
  - Prometheus rules evaluate `SentinelServiceDown`, `SentinelHighHttpErrorRate`, `SentinelHighP95Latency`, `SentinelDeploymentUnavailable`, `SentinelPodCrashLooping`, and `SentinelClusterMemoryHigh`.
  - Alertmanager forwards firing/resolved webhooks to `POST /api/alerts/prometheus` on `sentinel-api`, which records alert history and opens deduplicated, dependency-correlated Sentinel incidents.

### Logging — Loki + Grafana Alloy
- **Non-Privileged Collection (`30-loki-alloy.yaml`)**: Grafana Alloy (`grafana/alloy:v1.5.1`) runs as non-root UID `65534` using `loki.source.kubernetes` against the Kubernetes API (`pods`, `pods/log` read-only RBAC), avoiding root privileges and Docker Engine/host `/var/log` socket mounts.
- **Label & Cardinality Strategy**:
  - Indexed labels remain strictly bounded: `namespace`, `pod`, `container`, `service`.
  - High-cardinality `traceId` values are stored as structured metadata (`stage.structured_metadata`) rather than Loki index labels.
- **Secret Redaction**: Alloy pipelines apply regex replacement (`stage.replace`) masking `Bearer <token>`, `api_key`, `password`, `token`, and `secret` values before shipping to Loki, and Fastify/API queries apply a second redaction pass.
- **Retention**: Configured to `24h` by default via `observability.stack.retention` (with `compactor.retention_enabled: true` and `delete_request_store: filesystem`).

### Distributed Tracing — OpenTelemetry + Tempo
- **Context Propagation**:
  - `ride-gateway` parses incoming W3C `traceparent` or initializes a 128-bit trace ID, propagates `traceparent` headers on parallel calls to `driver-service`, `pricing-service`, and `payment-service`, attaches `x-trace-id` response headers, and exports OTLP HTTP/JSON spans (`500ms` timeout, fail-open).
  - `sentinel-api` initializes `@opentelemetry/sdk-node`, injects W3C `traceparent` headers into outbound calls to `sentinel-analyzer` (`/investigate`, `/k8s/overview`), and merges active `traceId`/`spanId` into Pino JSON logs via `activeTraceContextFields()`.
  - `sentinel-analyzer` instruments FastAPI with `FastAPIInstrumentor`, extracts incoming `traceparent`, and injects `traceId`/`spanId` into `_log_event` JSON logs.
- **Collector Pipeline (`40-tempo-otel.yaml`)**: OpenTelemetry Collector (`0.114.0`) receives OTLP gRPC (`4317`) and HTTP (`4318`), applies `memory_limiter` (`limit_mib: 160`) and `batch`, and exports traces to Tempo (`tempo:4317`) and OTLP metrics to `:8889` for Prometheus scraping.

### Dashboards — Grafana + Sentinel Console
- **Grafana (`50-grafana.yaml`, `51-grafana-dashboards.yaml`)**:
  - Exposed on `http://localhost:30300` (NodePort `30300`), authenticated via Kubernetes Secret (`sentinel-grafana-admin`), never hardcoded passwords in Git.
  - Pre-provisioned Prometheus, Loki (with `derivedFields` regex linking `traceId` to Tempo), and Tempo (with `tracesToLogsV2` linking spans to Loki) datasources plus three JSON dashboards (`sentinel-k8s-infra`, `sentinel-app-perf`, `sentinel-ai-ops`).
- **Sentinel Console (`apps/dashboard/components/sentinel-console.tsx`)**:
  - Queries Fastify proxy endpoints (`/api/observability/status`, `/metrics`, `/logs`, `/traces`, `/traces/:traceId`, `/alerts`), displays dynamic sparklines computed from live telemetry, surfaces trace/log/metric evidence in AI incidents, and explicitly renders `UNAVAILABLE` states whenever a backend is offline.

## 3. Resource Budget (Docker Desktop Apple Silicon)

| Component | Requests (CPU / Mem) | Limits (CPU / Mem) | Storage Mode (Local Default) |
| --- | --- | --- | --- |
| `kube-state-metrics` | 20m / 48Mi | 200m / 128Mi | Stateless |
| `prometheus` | 75m / 256Mi | 500m / 640Mi | `emptyDir` (`1Gi`) or PVC (`2Gi`), 24h retention |
| `alertmanager` | 20m / 32Mi | 150m / 96Mi | `emptyDir` (`128Mi`) |
| `loki` | 50m / 160Mi | 400m / 448Mi | `emptyDir` (`1Gi`) or PVC (`2Gi`), 24h retention |
| `grafana-alloy` | 30m / 64Mi | 250m / 192Mi | `emptyDir` (`128Mi`) |
| `tempo` | 50m / 160Mi | 400m / 448Mi | `emptyDir` (`1Gi`) or PVC (`2Gi`), 24h retention |
| `otel-collector` | 40m / 96Mi | 300m / 224Mi | Stateless (memory-limited 160MiB) |
| `grafana` | 50m / 128Mi | 300m / 256Mi | `emptyDir` (`256Mi`) or PVC (`1Gi`) |
| **Total Stack** | **335m / 944Mi** | **2.6 CPU / 2.43Gi** | Fits inside 10 CPU / 7.75 GiB local VM |

