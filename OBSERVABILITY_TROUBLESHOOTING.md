# Project Sentinel — Observability Troubleshooting Guide

## 1. Zsh Globbing Errors on Helm `--set` Array Arguments
- **Symptom:** `zsh: no matches found: rbac.allowedNamespaces[0]=demo`
- **Cause:** Unquoted square brackets trigger `zsh` filename globbing.
- **Fix:** Quote the full `--set` expression:
  ```bash
  --set 'rbac.allowedNamespaces[0]=demo'
  ```

## 2. Grafana Pod Stuck in `CreateContainerConfigError`
- **Symptom:** `Error: secret "sentinel-grafana-admin" not found` in `monitoring`.
- **Cause:** Chart defaults `observability.stack.grafana.existingSecret` to `sentinel-grafana-admin` so no default password is committed in Git.
- **Fix:** Create the secret in `monitoring` before running `helm upgrade`:
  ```bash
  kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f -
  kubectl create secret generic sentinel-grafana-admin -n monitoring \
    --from-literal=admin-user=admin \
    --from-literal=admin-password='<STRONG_PASSWORD>'
  ```

## 3. Loki Refusing to Start with `delete-request-store` Error
- **Symptom:** Loki logs show `compactor.delete-request-store should be configured when retention is enabled`.
- **Fix:** Verified in `charts/sentinel-ai/templates/observability/30-loki-alloy.yaml`: `compactor.delete_request_store: filesystem` is set whenever `retention_enabled: true`. Check `kubectl logs deployment/loki -n monitoring`.

## 4. Prometheus `kubernetes-nodes-cadvisor` Scrape Failures
- **Check Target Health:**
  ```bash
  kubectl -n monitoring exec deploy/prometheus -- wget -qO- http://localhost:9090/api/v1/targets
  ```
- **Common Causes:** Missing `nodes/proxy` or `nodes/metrics` ClusterRole permission, or API server proxy port issue. Ensure `ClusterRole sentinel-sentinel-ai-prometheus` binds cleanly to the `sentinel-sentinel-ai-prometheus` ServiceAccount in `monitoring`.

## 5. Missing Application RED Metrics (`http_requests_total`, `p95LatencyMs`)
- **Cause:** `ride-gateway`, `driver-service`, `pricing-service`, or `payment-service` has received zero traffic on `/rides` yet (prometheus counters appear lazily upon first non-probe request, or `/metrics` only has `service_up` and process gauges at idle).
- **Fix:** Run `node scripts/ride-load-test.mjs` against `http://localhost:30081` to generate `/rides` traffic across all four microservices and wait 10–15 seconds for Prometheus scrape interval (`10s`).

## 6. Tempo Shows Zero Traces
- **Check Collector & Tempo Health:**
  ```bash
  kubectl get pods -n monitoring -l app.kubernetes.io/component=otel-collector
  kubectl get pods -n monitoring -l app.kubernetes.io/component=tempo
  kubectl logs deployment/otel-collector -n monitoring --tail=50
  ```
- **Verify Endpoint Env:** Confirm `OTEL_EXPORTER_OTLP_ENDPOINT` in `sentinel-system` and `demo` points to `http://otel-collector.monitoring.svc.cluster.local:4318/v1/traces`.
- **Note:** Telemetry export is fail-open by design; collector downtime logs/ignores timeouts (`500ms`–`2s`) and does not interrupt `ride-gateway` traffic or Sentinel Kubernetes remediation.

## 7. Sentinel UI Shows `PROMETHEUS UNAVAILABLE` / `LOKI UNAVAILABLE` / `TEMPO UNAVAILABLE`
- **Verify Behavior:** Sentinel never fabricates fallback metrics when telemetry backends are unreachable.
- **Check In-Cluster DNS & Env Vars on `sentinel-api`:**
  ```bash
  kubectl -n sentinel-system exec deploy/sentinel-sentinel-ai-api -- env | grep -E "PROMETHEUS_URL|LOKI_URL|TEMPO_URL|GRAFANA"
  kubectl get pods -n monitoring
  ```
  Ensure `PROMETHEUS_URL`, `LOKI_URL`, and `TEMPO_URL` resolve cleanly to `monitoring.svc.cluster.local` services.

## 8. High Memory Pressure on Docker Desktop
- **Inspect Resource Consumption:**
  ```bash
  kubectl top pods -A 2>/dev/null || docker stats --no-stream
  ```
- **Reduce Footprint:** Lower `observability.stack.retention` (e.g., `6h`), set `--set observability.stack.prometheus.retentionSize=256MB`, or disable optional components via `--set observability.stack.enabled=false`.

