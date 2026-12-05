# Project Sentinel — Observability Integration Audit

**Cluster Environment Verified:** macOS (Apple Silicon `arm64`), Docker Desktop (`docker-desktop` context, Kubernetes `v1.36.1`, `10 CPU`, `8,124,452 Ki` RAM, `hostpath` StorageClass), Helm `v4.3.2`.

---

## 1. Existing Telemetry & Monitoring Inventory

| Component | File(s) Inspected | Current Behavior | Real vs. Incomplete |
|---|---|---|---|
| **Fastify API Telemetry** | `apps/api/src/telemetry.ts`, `apps/api/src/store.ts` | `@opentelemetry/sdk-node` initializes OTLP HTTP exporters *only* when `OTEL_EXPORTER_OTLP_ENDPOINT` is non-empty; metrics are pushed via OTLP (no `/metrics` scrape endpoint). `IncidentStore` holds a rolling in-memory request sample window (`15s` SLO / `30m` chart). | **Partial** — OTLP endpoint defaults to `""` in Kubernetes Helm (`values.yaml`), disabling OTel traces/metrics; no Prometheus `/metrics`; no `traceId` in Pino logs. |
| **FastAPI Analyzer Telemetry** | `apps/analyzer/src/telemetry.py`, `apps/analyzer/src/main.py` | Configures `TracerProvider` and `MeterProvider` when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; instruments FastAPI. `mcp_client.py` targets SigNoz MCP (`http://localhost:8000/mcp`). | **Partial** — OTLP disabled in cluster (`OTEL_EXPORTER_OTLP_ENDPOINT=""`); SigNoz MCP fails with `ConnectError`; no `/metrics` Prometheus endpoint; structured JSON logs omit `traceId`/`spanId`. |
| **Ride Booking Demo Services** | `apps/ride-services/src/server.ts` | Raw Node HTTP services (`ride-gateway`, `driver-service`, `pricing-service`, `payment-service`) posting JSON outcomes/heartbeats to `/api/telemetry/ingest`. | **Incomplete** — No Prometheus `/metrics` endpoint, no OpenTelemetry trace generation, and no W3C `traceparent` header propagation across gateway → backend calls. |
| **Frontend Dashboard** | `apps/dashboard/components/sentinel-console.tsx` | Polls `/api/dashboard` and `/api/k8s/status` every 4s. Displays live K8s nodes/pods/deployments and HTTP rolling metrics. | **Incomplete** — Contains a hardcoded SVG path in `MetricSparkline()`; no real Prometheus infra metrics (CPU/Mem/Disk/Network), no Grafana links, no Loki Logs Explorer, and no Distributed Tracing trace waterfall/correlation view. |
| **Helm & Infrastructure** | `charts/sentinel-ai/values.yaml`, `infra/otel/README.md` | Installs API, Analyzer, Dashboard, Postgres, Redis, CRD, and RBAC into `sentinel-system` / `demo`. `observability.otlpEndpoint: ""`. | **Missing Stack** — No Prometheus, Alertmanager, kube-state-metrics, Grafana, Loki, Grafana Alloy, OpenTelemetry Collector, or Tempo manifests exist. |

---

## 2. Broken / Missing Connections Found

1. **No Real Metrics Pipeline:** Applications do not expose `/metrics` for Prometheus scraping, and Kubernetes kubelet/cAdvisor + `kube-state-metrics` are not scraped anywhere. Node CPU, memory, disk, network, pod restarts, and HTTP latency histograms are unavailable in Prometheus.
2. **Trace Propagation Break:** Because `apps/ride-services` lacks trace propagation and `sentinel-api`/`sentinel-analyzer` have OTLP disabled (`otlpEndpoint: ""`) and do not log `trace_id`, end-to-end traces from client gateway → microservices and API → AI workflow do not exist.
3. **Siloed Logs:** Pod logs remain ephemeral inside container stdout; no Grafana Alloy collector or Loki backend collects, labels, redacts, or retains logs across `demo`, `sentinel-system`, and `monitoring`.
4. **AI Agents Lack Prometheus / Loki / Tempo Context:** `MonitoringAgent` and `RootCauseAnalysisAgent` query `SigNozMcpClient` (which fails when SigNoz isn't installed) and `IncidentStore`'s 30-line memory ring, rather than querying real Prometheus metrics, Loki logs, and Tempo traces.
5. **No Prometheus Alert Webhook Handler:** Fastify only exposes `/api/alerts/signoz`, with no `/api/alerts/prometheus` Alertmanager receiver or real PromQL alerting rules wired into incident creation.

---

## 3. Target Architecture Plan (Lightweight for Local MacBook Air)

Deploy an optional, Helm-integrated **`monitoring`** namespace stack (`observability.stack.enabled=true`):
- **Prometheus (`v2.55.1`):** Scrapes `kube-state-metrics`, Kubernetes nodes/cAdvisor (CPU, memory, disk, network), `otel-collector` (`:8889`), `sentinel-api` (`:4000/metrics`), `sentinel-analyzer` (`:8001/metrics`), `ride-*` pods in `demo` via `prometheus.io/scrape`, plus evaluates PromQL alert rules routed to Alertmanager.
- **Alertmanager (`v0.27.0`):** Sends grouped alerts to `POST http://sentinel-sentinel-ai-api.sentinel-system.svc.cluster.local:4000/api/alerts/prometheus`.
- **kube-state-metrics (`v2.14.0`):** Lightweight read-only Kubernetes state exporter (nodes, pods, restarts, waiting reasons, deployment replicas).
- **Loki (`3.3.2`) + Grafana Alloy (`v1.5.1`):** Non-privileged `loki.source.kubernetes` pod log collection with namespace/pod/container/service/severity labels and redaction of tokens/passwords/secrets.
- **OpenTelemetry Collector (`0.114.0`) + Grafana Tempo (`2.6.1`):** OTLP HTTP/gRPC (`4317`/`4318`) pipeline exporting traces to Tempo and metrics to Prometheus, fail-open so outages never interrupt Sentinel or `ride-demo`.
- **Grafana (`11.4.0`):** Auto-provisioned Prometheus, Loki, and Tempo datasources (with trace↔log correlation) and 3 reproducible dashboards, with admin credentials via Kubernetes Secret.

---

## 4. Resolved Implementation & Verification Status

All gaps identified in Sections 1–2 have been implemented and verified live against the local `docker-desktop` cluster:

- **Application & Control-Plane Instrumentation:** Added Prometheus `/metrics` endpoints (`apps/ride-services/src/server.ts`, `apps/api/src/telemetry.ts`, `apps/analyzer/src/telemetry.py`), W3C `traceparent` header propagation across `ride-gateway` → backend services and `sentinel-api` → `sentinel-analyzer`, trace-correlated JSON logs (`traceId`, `spanId`), and fail-open OTLP trace export.
- **Helm Observability Stack:** Added native templates under `charts/sentinel-ai/templates/observability/` (`kube-state-metrics`, `prometheus` scraping kubelet `/metrics/resource` + cAdvisor `/metrics/cadvisor` + app pods + `sentinel-api`/`sentinel-analyzer`, `alertmanager`, `loki`, non-privileged `grafana-alloy`, `tempo`, `otel-collector`, and `grafana`), achieving `20/20` healthy Prometheus targets and `0` restarts across all pods.
- **AI, Backend & Dashboard Live Connections:** Added `ObservabilityClient` (`apps/analyzer/src/observability.py`), `apps/api/src/observability.ts` (`/api/observability/*` + `/api/alerts/prometheus`), and live Prometheus/Loki/Tempo views + dynamic `MetricSparkline` in `apps/dashboard/components/sentinel-console.tsx`.
- **Live Verification Outcomes:** Confirmed live 7-span Tempo trace propagation + 4 correlated Loki logs (`traceId: 5e4eb57a85fa177d34d4fa4abdf0d767`), fail-open resilience while `otel-collector` scaled to `0`, live Alertmanager webhook incident creation (`ALT-1796491525981-8dl1` / `INC-01E533EC`), and autonomous Kubernetes recovery verified by rollout, ride telemetry, and Prometheus (`INC-CD22FE6A`).
