# macOS Docker Desktop Kubernetes Setup & Real Self-Healing Guide

This guide walks step-by-step through running **Project Sentinel** with **real Kubernetes self-healing** on **macOS** using **Docker Desktop Kubernetes** (`zsh`). Every remediation stays strictly bounded to the `demo` namespace via `RemediationPolicy`, least-privilege RBAC, and explicit approval/loop-guard safety controls.

---

## 1. Prerequisites (macOS)

Ensure these tools are installed and Docker Desktop Kubernetes is running:

```bash
# Install Helm v3 if not already present
brew install helm

# Check client tools
docker version
kubectl version --client
helm version
corepack --version
uv --version
```

Enable Kubernetes inside Docker Desktop:
1. Open **Docker Desktop → Settings → Kubernetes**.
2. Check **Enable Kubernetes** and click **Apply & Restart**.
3. Give Docker Desktop at least **4 CPU cores** and **6–8 GB RAM** under **Settings → Resources** (needed for Postgres, Redis, API, Analyzer, Dashboard, and 8 ride-demo Pods).

Verify cluster connectivity:

```bash
kubectl config use-context docker-desktop
kubectl get nodes
```

**Expected output:**
```text
Switched to context "docker-desktop".
NAME             STATUS   ROLES           AGE   VERSION
docker-desktop   Ready    control-plane   ...   v1.xx.x
```

---

## 2. Build Local Container Images

Docker Desktop Kubernetes shares the local Docker daemon image cache directly (`imagePullPolicy: IfNotPresent`). Note that `apps/analyzer/Dockerfile` uses `TARGETARCH` and verifies `kubectl` via SHA-256 automatically for Apple Silicon (`arm64`) or Intel (`amd64`).

```bash
cd /Users/jairam/Downloads/Sentinel-AI-main

# 1. Build @sentinel/ride-services TypeScript bundle, then ride-demo image
corepack pnpm --filter @sentinel/ride-services build
docker build -f apps/ride-services/Dockerfile -t sentinel-ride-service:v3 .

# 2. Build Sentinel API, Analyzer (with kubectl v1.34.1), and Dashboard images
docker build -f apps/api/Dockerfile -t sentinel-ai/api:local .
docker build -f apps/analyzer/Dockerfile -t sentinel-ai/analyzer:local apps/analyzer
docker build -f apps/dashboard/Dockerfile -t sentinel-ai/dashboard:local .

# Confirm all 4 images exist locally
docker images | grep sentinel
```

**Expected output:**
```text
sentinel-ai/dashboard      local   ...
sentinel-ai/analyzer       local   ...
sentinel-ai/api            local   ...
sentinel-ride-service      v3      ...
```

---

## 3. Configure Namespaces & Secrets (Safe Defaults First)

Never embed real passwords or API keys in Git-tracked YAML files. Provision runtime secrets in `sentinel-system`:

```bash
# Create control-plane and workload namespaces
kubectl create namespace sentinel-system --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace demo --dry-run=client -o yaml | kubectl apply -f -

# Required PostgreSQL password secret (generate a random local secret)
kubectl -n sentinel-system create secret generic sentinel-postgres \
  --from-literal=password="$(openssl rand -base64 24 | tr -d '/+=')" \
  --dry-run=client -o yaml | kubectl apply -f -

# Optional: Google Gemini API key (leave empty to verify deterministic RCA mode)
# Replace REPLACE_WITH_YOUR_KEY only locally in your terminal session
kubectl -n sentinel-system create secret generic sentinel-runtime-llm \
  --from-literal=llm-api-key="${GEMINI_API_KEY:-}" \
  --from-literal=gemini-api-key="${GEMINI_API_KEY:-}" \
  --dry-run=client -o yaml | kubectl apply -f -
```

---

## 4. Validate Helm Chart & Install Sentinel (Simulation Mode First)

```bash
# Lint templates and render YAML locally before installing
helm lint ./charts/sentinel-ai --set postgres.existingSecret=sentinel-postgres
helm template sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set postgres.existingSecret=sentinel-postgres > /tmp/sentinel-rendered.yaml
kubectl apply --dry-run=client -f /tmp/sentinel-rendered.yaml

# Install release in default safe simulation mode first
helm upgrade --install sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set postgres.existingSecret=sentinel-postgres \
  --set analyzer.llm.existingSecret=sentinel-runtime-llm \
  --set analyzer.llm.provider=gemini

kubectl -n sentinel-system rollout status deployment/sentinel-sentinel-ai-api --timeout=120s
kubectl -n sentinel-system rollout status deployment/sentinel-sentinel-ai-analyzer --timeout=120s
kubectl -n sentinel-system rollout status deployment/sentinel-sentinel-ai-dashboard --timeout=120s
kubectl -n sentinel-system get pods
```

**Expected output:**
```text
deployment "sentinel-sentinel-ai-api" successfully rolled out
deployment "sentinel-sentinel-ai-analyzer" successfully rolled out
deployment "sentinel-sentinel-ai-dashboard" successfully rolled out
```

Verify the `RemediationPolicy` CRD and least-privilege `demo` RBAC were installed:

```bash
kubectl get crd remediationpolicies.sentinel.ai
kubectl -n demo get role,rolebinding
kubectl auth can-i patch deployments.apps \
  --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer -n demo
kubectl auth can-i patch deployments.apps \
  --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer -n kube-system
```

**Expected output:**
```text
yes    # permitted in demo
no     # denied in kube-system (and default / production)
```

---

## 5. Apply `RemediationPolicy` CRs & Enable Bounded Live Mode for `demo`

```bash
# Apply per-service policies enforcing allowed actions and min/max replica bounds (2..4)
kubectl apply -f infra/k8s/ride-demo-policies.yaml
kubectl -n demo get remediationpolicies.sentinel.ai

# Explicitly opt into bounded live Kubernetes execution strictly for namespace 'demo'
helm upgrade sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --reuse-values \
  --set analyzer.executionMode=live \
  --set analyzer.kubectlEnabled=true \
  --set analyzer.recoveryReplicas=4 \
  --set analyzer.verificationSettleSeconds=20 \
  --set 'rbac.allowedNamespaces[0]=demo'

kubectl -n sentinel-system rollout status deployment/sentinel-sentinel-ai-analyzer --timeout=120s
```

---

## 6. Deploy the 4 Real Ride-Booking Microservices in `demo`

```bash
kubectl apply -f infra/k8s/ride-demo.yaml
for svc in ride-gateway driver-service pricing-service payment-service; do
  kubectl -n demo rollout status deployment/$svc --timeout=90s
done
kubectl -n demo get deploy,pods,svc
```

**Expected output:**
```text
NAME                              READY   UP-TO-DATE   AVAILABLE
deployment.apps/driver-service    2/2     2            2
deployment.apps/payment-service   2/2     2            2
deployment.apps/pricing-service   2/2     2            2
deployment.apps/ride-gateway      2/2     2            2
```

Expose Sentinel's Dashboard (`:3000`) and API (`:4000`) in separate terminals via port-forwarding:

```bash
# Terminal A: Sentinel API
kubectl -n sentinel-system port-forward svc/sentinel-sentinel-ai-api 4000:4000

# Terminal B: Sentinel Command Console Dashboard
kubectl -n sentinel-system port-forward svc/sentinel-sentinel-ai-dashboard 3000:3000
```

Verify initial API health:

```bash
curl -s http://localhost:4000/health | python3 -m json.tool
```

Expected: `"status": "ok"`, `"persistence": "postgres"`.

---

## 7. Live Recovery Test Procedure

### Part A: Autonomous Self-Healing (`driver-service` Scaled to Zero)

```bash
# Terminal C: Start live concurrent traffic against ride-gateway (NodePort 30081)
cd /Users/jairam/Downloads/Sentinel-AI-main
RIDE_API_URL=http://localhost:30081 CONCURRENCY=2 DURATION_SECONDS=240 REQUEST_INTERVAL_MS=350 \
  node scripts/ride-load-test.mjs
```

Wait ~10 seconds until `requests=... success=... failed=0` appears and open **http://localhost:3000** to observe all 4 services reporting **healthy** latency and 0% error rate.

Now deliberately trigger a real Kubernetes outage on **only** `driver-service`:

```bash
# Terminal D: Inject real failure in demo namespace
kubectl scale deployment driver-service -n demo --replicas=0
```

Watch the autonomous recovery unfold (~25–40 seconds including the 20s telemetry settle window):

```bash
kubectl get deployment driver-service -n demo -w
```

Verify the incident outcome via API:

```bash
curl -s http://localhost:4000/api/incidents | python3 -m json.tool
```

**Expected live outcome:**
- `ride-gateway` reports failed `503` calls to `driver-service` to `/api/telemetry/ingest`.
- Sentinel opens an incident automatically with `status: investigating`, inspects Kubernetes (`desiredReplicas: 0, availableReplicas: 0`), and checks `driver-service-recovery` (`minReplicas: 2, maxReplicas: 4`).
- `execution.mode` = `"live"`, `execution.outcome` confirms `kubectl -n demo scale deployment driver-service --replicas=4`.
- `driver-service` reaches `4/4` ready replicas.
- After waiting `SENTINEL_VERIFY_SETTLE_SECONDS` (`20s` > `TELEMETRY_WINDOW_MS=15s`), Sentinel re-queries `/api/telemetry/services/driver-service`, confirms healthy fresh HTTP 200 traffic (`errorRate < 5%`), sets `verification.healthy = true`, marks `status = "resolved"`, and persists a post-incident report + SHA-256 audit entry.

### Part B: Human-in-the-Loop Approval Gate Verification

```bash
# Switch Sentinel into approval_required mode
curl -s -X PATCH http://localhost:4000/api/settings/remediation-mode \
  -H 'content-type: application/json' \
  -d '{"remediationMode":"approval_required"}' | python3 -m json.tool

# Trigger outage again (ensure load generator is running; wait >30s after previous incident cooldown)
kubectl scale deployment driver-service -n demo --replicas=0
```

Verify execution is **paused** (deployment stays `0/0` replicas):

```bash
kubectl get deployment driver-service -n demo
# Replicas must remain 0/0 until approved!
INCIDENT_ID=$(curl -s http://localhost:4000/api/incidents | python3 -c "import sys,json; print(next(i['id'] for i in json.load(sys.stdin) if i['status']=='awaiting_approval'))")
echo "Pending incident: $INCIDENT_ID"
```

Now approve via UI (**Command Center → Approve safe action**) or API:

```bash
curl -s -X POST "http://localhost:4000/api/incidents/${INCIDENT_ID}/approve" \
  -H 'content-type: application/json' \
  -d '{"operator":"Local SRE","note":"Verified 0-replica driver outage"}' | python3 -m json.tool

kubectl get deployment driver-service -n demo -w
# Deployment scales to 4/4, rollout + telemetry verify healthy, and status transitions to resolved.
```

---

## 8. Evidence Proving Real Recovery (Not Simulated)

Collect and verify these 6 objective artifacts:

1. **Incident Record (`/api/incidents/:id`):**
   - `investigation.execution.mode == "live"` (NOT `"simulate"` or `"sandbox"`)
   - `investigation.telemetry.kubernetes.available == true` with before `desiredReplicas == 0` and after `readyReplicas == 4`
   - `investigation.verification.simulated == false` and `investigation.verification.healthy == true`
2. **Audit Log Verification (`/api/audit/verify`):** `valid: true`, recording actor + action `recovery.scale`.
3. **Kubernetes Pod UIDs & Start Times (`kubectl get pods -n demo -l app=driver-service -o wide`):** Fresh pod names/timestamps created **after** the outage timestamp.
4. **Kubernetes Events (`kubectl get events -n demo --sort-by=.lastTimestamp`):** Both `ScalingReplicaSet ... Scaled down replica set ... to 0` and `ScalingReplicaSet ... Scaled up replica set ... to 4`.
5. **Analyzer Logs (`kubectl -n sentinel-system logs deployment/sentinel-sentinel-ai-analyzer --tail=50`):** Structured JSON HTTP request logs showing `POST /investigate` completing after rollout + settle.
6. **Live Load Generator Output:** `failed=...` rises during outage, then `failed` stops incrementing while `success` climbs cleanly once `driver-service` pods pass readiness probes.

---

## 9. Failure Troubleshooting Guide

| Symptom | Root Cause | Resolution |
|---|---|---|
| Pods stuck in `ErrImagePull` or `ImagePullBackOff` | Local image tag not found in Docker Desktop daemon or `pullPolicy: Always` used | Rebuild local tags (`sentinel-ai/*:local`, `sentinel-ride-service:v3`) and confirm `imagePullPolicy: IfNotPresent`. |
| Analyzer logs `403 Forbidden` on `rollout status` or `rollout undo` | Old RBAC Role missing `replicasets` or `watch` verbs | Re-apply updated `charts/sentinel-ai/templates/serviceaccount-rbac.yaml` (`helm upgrade`) or `kubectl apply -f infra/k8s/sentinel-rbac.yaml`. |
| Incident closes too slowly or stays `blocked` despite `4/4` Ready pods | `verificationSettleSeconds` shorter than 15s SLO rolling window, leaving old 503 samples inside window | Ensure `analyzer.verificationSettleSeconds >= 20` (`> TELEMETRY_WINDOW_MS=15000`) and keep `ride-load-test.mjs` running so fresh 200 OK traffic replaces failures. |
| `driver-service` stays scaled at 0 with no auto-incident | `ride-load-test.mjs` is not running (<12 request samples), or heartbeat grace window hasn't expired (25s), or API telemetry URL misconfigured | Confirm `ride-demo-config` `SENTINEL_TELEMETRY_URL` resolves (`sentinel-sentinel-ai-api.sentinel-system.svc.cluster.local:4000` for in-cluster Helm, or `http://host.docker.internal:4000/api/telemetry/ingest` if API runs on macOS host). |
| Analyzer blocks 4th remediation with `"Recovery loop guard triggered"` | Intentionally triggered >3 recovery executions on the same `namespace/service` within 300 seconds | Expected safety behavior preventing crash loops; inspect failing deployment or wait 5 minutes / restart analyzer after fixing root cause. |
| API times out before Analyzer finishes live rollout + settle | `ANALYZER_TIMEOUT_MS` too low for slow container pull/startup + 20s settle | Default is bumped to `120000` ms (`120s`); increase `ANALYZER_TIMEOUT_MS` env var on API if cluster pulls slow images. |
| `scale` action ignored or clamped unexpectedly | `RemediationPolicy` CRD defines tighter `minReplicas`/`maxReplicas` or excludes `scale` | Inspect `kubectl -n demo get remediationpolicies.sentinel.ai -o yaml` (`minReplicas: 2`, `maxReplicas: 4` in `infra/k8s/ride-demo-policies.yaml`). |

