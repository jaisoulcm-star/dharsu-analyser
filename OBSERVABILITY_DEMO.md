# Project Sentinel — Live Observability Demonstration Runbook

This walkthrough reproduces the live observability, distributed tracing, Prometheus alerting, AI evidence correlation, and Kubernetes self-healing demonstration verified against `docker-desktop`.

## Step 1 — Verify Cluster & Observability Services
Confirm pods are `1/1 Running` across `monitoring`, `sentinel-system`, and `demo`:

```bash
kubectl get pods -n monitoring
kubectl get pods -n sentinel-system
kubectl get pods -n demo
```

Port-forward the Sentinel Dashboard in one terminal to inspect live telemetry in the browser:

```bash
kubectl port-forward -n sentinel-system svc/sentinel-sentinel-ai-dashboard 3000:3000
```

Access UIs directly:
- **Sentinel Console:** `http://localhost:3000` (open `#observability` tab for live stack status, Prometheus metrics, Loki logs, and Tempo trace waterfall)
- **Grafana:** `http://localhost:30300` (log in with secret `sentinel-grafana-admin` credentials)
- **Prometheus:** `http://localhost:30090`
- **Ride Gateway:** `http://localhost:30081`

## Step 2 — Generate Distributed Traffic & Inspect End-to-End Trace Waterfall
Send a ride booking request through `ride-gateway` and capture its `traceId`:

```bash
curl -sS -X POST http://localhost:30081/rides
```

Expected response includes a distributed W3C `traceId` spanning `ride-gateway` → `driver-service`, `pricing-service`, and `payment-service`. Wait ~12 seconds for scrape/batching, then inspect:
1. **Prometheus (`/api/observability/metrics` or `http://localhost:30090`):** Request rates (`http_requests_total`), 5xx errors (`http_request_errors_total`), p95 latency histograms (`http_request_duration_seconds_bucket`), cluster CPU/memory (`node_cpu_usage_seconds_total`, `node_memory_working_set_bytes`), disk (`container_fs_usage_bytes`), and network Rx/Tx (`container_network_receive_bytes_total`).
2. **Loki (Logs Explorer in Sentinel `#observability` or Grafana Explore):** Structured JSON logs across `demo` and `sentinel-system` containing `traceId`, `spanId`, `service`, and `namespace`. Click a `traceId` button to jump directly to the Tempo waterfall.
3. **Tempo (`GET /api/observability/traces/<traceId>`):** Displays all 7 child and server spans (`POST /rides`, `HTTP GET driver-service` / `pricing-service` / `payment-service`, and downstream handler spans) along with correlated Loki logs.

## Step 3 — Verify Fail-Open Telemetry Resilience
Scale down `otel-collector` and confirm application traffic succeeds cleanly without blocking:

```bash
kubectl scale deployment otel-collector -n monitoring --replicas=0
curl -sS -w " HTTP:%{http_code}\n" -X POST http://localhost:30081/rides
kubectl scale deployment otel-collector -n monitoring --replicas=1
```

`ride-gateway` returns `HTTP 201` (`driver_assigned`) even while the OTel Collector is unavailable.

## Step 4 — Inject Real Service Failure & Watch Autonomous Healing
Trigger a real workload outage in `demo`:

```bash
kubectl scale deployment driver-service -n demo --replicas=0
```

Send ride requests (`POST http://localhost:30081/rides`) while `driver-service` is unavailable, then inspect:
1. **Detection & AI Evidence:** Sentinel opens a live Kubernetes incident (verified live as `INC-CD22FE6A` with status progressing from `investigating` → `resolved`), gathers live Prometheus (`rps`, `p95LatencyMs`, `podCpuCores`, `podMemoryMb`, `podRestarts`), Loki logs, and Tempo trace IDs via `ObservabilityClient`, and selects `scale` → `4` replicas under `RemediationPolicy driver-service-recovery`.
2. **Verification Before Closure:** Sentinel checks `kubectl rollout status`, verifies fresh `ride-service` telemetry, and runs a Prometheus post-recovery check before marking the incident `resolved` at `100%`.

## Step 5 — Verify Live Prometheus → Alertmanager → Sentinel Alert Webhook
Inject sustained high latency (> 1000 ms for 30 s) using `FAIL_MODE=slow` on `pricing-service`:

```bash
kubectl set env deployment/pricing-service FAIL_MODE=slow -n demo
for i in $(seq 1 25); do curl -s -X POST http://localhost:30081/rides > /dev/null & sleep 2; done
wait
```

Prometheus rule `SentinelHighP95Latency` fires and Alertmanager delivers a webhook payload to `POST /api/alerts/prometheus` on `sentinel-api`, creating a `prometheus-alert` incident and recording the alert in `/api/observability/alerts`.

Restore clean baseline afterward:

```bash
kubectl set env deployment/pricing-service FAIL_MODE- -n demo
kubectl scale deployment driver-service -n demo --replicas=2
```

