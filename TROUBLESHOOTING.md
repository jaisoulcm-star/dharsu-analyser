# Project Sentinel — Kubernetes Self-Healing Troubleshooting Guide

Common issues when building, deploying, or running live Kubernetes self-healing on macOS Docker Desktop and how to resolve them.

---

## 1. `zsh: no matches found: rbac.allowedNamespaces[0]=demo`
- **Cause:** `zsh` interprets `[0]` as a filename glob before calling `helm`.
- **Fix:** Always quote the Helm `--set` expression:
  ```bash
  --set 'rbac.allowedNamespaces[0]=demo'
  ```

## 2. `/health` Reports `"persistence":"memory-fallback"` Instead of `"postgres"`
- **Cause:** On initial Helm install, `sentinel-api` boots in <1s while `postgres:16-alpine` takes ~5–10s to finish `initdb`, or `SENTINEL_PG_CONNECT_RETRIES` is set to `1`.
- **Fix:** `PostgresPersistence.start()` retries up to `SENTINEL_PG_CONNECT_RETRIES` (`12` in Helm `api.yaml`, 1.5s interval). If Postgres took longer than 18s on cold volume creation, restart API once Postgres is `1/1 Running`:
  ```bash
  kubectl -n sentinel-system rollout restart deployment/sentinel-sentinel-ai-api
  ```

## 3. Approved Incident Stays Stuck in `status=planned` (`62%`)
- **Cause (Fixed):** Earlier versions reused `jobId: incident.id` in BullMQ (`apps/api/src/queue.ts`), so Redis dropped the second post-approval dispatch as a duplicate job ID.
- **Fix:** Ensure `sentinel-ai/api:local` includes the unique dispatch `jobId` (`${incident.id}-${incident.status}-${approval}-${timestamp}`). Rebuild and restart API if running an older image.

## 4. Rebuilt `:local` Docker Image Not Picked Up by Pods
- **Cause:** Deployments use `imagePullPolicy: IfNotPresent` with mutable `:local` tags.
- **Fix:** Rebuild cleanly, verify timestamp in `docker images`, and run `kubectl -n sentinel-system rollout restart` on `api`/`analyzer`/`dashboard`.

## 5. `403 Forbidden` on `rollout status`, `rollout undo`, or `nodes` Inspection
- **Cause:** Missing `replicasets`, `watch` verbs, `deployments/scale` `update`, or cluster read-only `nodes`/`namespaces` Role/ClusterRole.
- **Fix:** Apply updated Helm chart RBAC (`helm upgrade ...`) or `kubectl apply -f infra/k8s/sentinel-rbac.yaml` and confirm with:
  ```bash
  kubectl auth can-i patch deployments.apps --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer -n demo
  kubectl auth can-i get nodes --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer
  ```

## 6. Healthy Microservices Showed `"degraded"` Despite Low Latency & `0%` Errors
- **Cause (Fixed):** On ultra-fast local container traffic (`3ms` -> `7ms`), median absolute deviation (`MAD`) had near-zero variance and flagged a 4ms blip as a statistical anomaly.
- **Fix:** Minimum significance floors (`p95LatencyMs >= 250ms`, `errorRate >= 2%`, `cpu >= 35%`, `mem >= 45%`) prevent statistical noise on sub-10ms local cluster responses.

## 7. `helm install` Fails Looking for Existing Secret `sentinel-postgres`
- **Cause:** By design, the Helm chart refuses to install with hardcoded or empty DB passwords.
- **Fix:** Create the secret first:
  ```bash
  kubectl -n sentinel-system create secret generic sentinel-postgres --from-literal=password="..."
  ```

## 8. Port-Forward Fails With `address already in use`
- **Cause:** An older `kubectl port-forward` or host dev process is still listening on `:3000` or `:4000`.
- **Fix:** Check listeners cleanly (`lsof -i :3000 -i :4000`) and terminate stale port-forward processes before re-running.

## 9. Incident Blocked With `"Recovery loop guard triggered"`
- **Cause:** More than `3` live recovery executions ran against the same `namespace/service` within `300` seconds.
- **Fix:** Intentional safety control against crash-looping/thrashing. Inspect underlying pod logs (`kubectl -n demo logs ... --previous`), fix the workload bug, and wait 5 minutes (or restart analyzer for a fresh test window).

## 10. Dashboard Shows `"KUBECTL_ENABLED is false (simulation mode)"`
- **Cause:** Default safe chart values keep `analyzer.executionMode=simulate` and `analyzer.kubectlEnabled=false`.
- **Fix:** Explicitly opt into bounded live mode for `demo`:
  ```bash
  helm upgrade sentinel ./charts/sentinel-ai -n sentinel-system --reuse-values \
    --set analyzer.executionMode=live --set analyzer.kubectlEnabled=true --set 'rbac.allowedNamespaces[0]=demo'
  ```

