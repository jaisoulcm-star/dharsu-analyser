# Project Sentinel — Docker Desktop Kubernetes Setup Guide (macOS Apple Silicon)

Verified against **macOS (Apple Silicon `arm64`)**, **Docker Desktop (`docker://29.10.1`, context `desktop-linux`)**, **Kubernetes `v1.36.1` (`docker-desktop`)**, **`kubectl`**, and **Helm `v4.3.2`**.

---

## 1. Verify Cluster & Tools (`zsh`)

```bash
kubectl config use-context docker-desktop
kubectl get nodes -o wide
helm version --short
docker images | head -n 5
```

**Expected output:** `docker-desktop   Ready   control-plane   v1.36.1   arm64`

---

## 2. Build the 4 Local Container Images

```bash
cd /Users/jairam/Downloads/Sentinel-AI-main

# 1. Compile ride-services TypeScript bundle & build image
corepack pnpm --filter @sentinel/ride-services build
docker build -f apps/ride-services/Dockerfile -t sentinel-ride-service:v3 .

# 2. Build Sentinel API, Analyzer (includes SHA-256 verified kubectl v1.35.0), and Dashboard
docker build -f apps/api/Dockerfile -t sentinel-ai/api:local .
docker build -f apps/analyzer/Dockerfile -t sentinel-ai/analyzer:local apps/analyzer
docker build -f apps/dashboard/Dockerfile -t sentinel-ai/dashboard:local .
```

**Expected output:** All 4 images (`sentinel-ride-service:v3`, `sentinel-ai/api:local`, `sentinel-ai/analyzer:local`, `sentinel-ai/dashboard:local`) finish cleanly.

---

## 3. Create Namespaces & Runtime Secrets

Never commit passwords or API keys. Provision secrets directly in `sentinel-system`:

```bash
kubectl create namespace sentinel-system --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace demo --dry-run=client -o yaml | kubectl apply -f -

# Required PostgreSQL secret
PG_PASS="$(openssl rand -base64 24 | tr -d '/+=')"
kubectl -n sentinel-system create secret generic sentinel-postgres \
  --from-literal=password="$PG_PASS" \
  --dry-run=client -o yaml | kubectl apply -f -
unset PG_PASS

# Optional Google Gemini API key (leave empty to run with deterministic RCA fallback)
kubectl -n sentinel-system create secret generic sentinel-runtime-llm \
  --from-literal=llm-api-key="${GEMINI_API_KEY:-}" \
  --from-literal=gemini-api-key="${GEMINI_API_KEY:-}" \
  --dry-run=client -o yaml | kubectl apply -f -
```

---

## 4. Validate Chart & Install Sentinel in `sentinel-system`

> **Note (`zsh` quoting):** Always quote `'rbac.allowedNamespaces[0]=demo'` in `zsh` so `[0]` is not treated as a shell glob.

```bash
# 1. Lint templates before installing
helm lint ./charts/sentinel-ai --set postgres.existingSecret=sentinel-postgres

# 2. Install safely (start in simulation mode OR bounded live mode strictly scoped to demo)
helm upgrade --install sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set postgres.existingSecret=sentinel-postgres \
  --set analyzer.llm.existingSecret=sentinel-runtime-llm \
  --set analyzer.llm.provider=gemini \
  --set analyzer.executionMode=live \
  --set analyzer.kubectlEnabled=true \
  --set analyzer.recoveryReplicas=4 \
  --set analyzer.verificationSettleSeconds=20 \
  --set 'rbac.allowedNamespaces[0]=demo'

# 3. Wait for all 5 deployments
for dep in postgres redis analyzer api dashboard; do
  kubectl -n sentinel-system rollout status "deployment/sentinel-sentinel-ai-${dep}" --timeout=180s
done
kubectl -n sentinel-system get pods -o wide
```

**Expected output:** All 5 pods (`postgres`, `redis`, `analyzer`, `api`, `dashboard`) report `1/1 Running` (`0` restarts).

---

## 5. Verify CRD & Least-Privilege RBAC

```bash
kubectl get crd remediationpolicies.sentinel.ai
kubectl auth can-i patch deployments.apps --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer -n demo
kubectl auth can-i patch deployments.apps --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer -n kube-system
kubectl auth can-i get nodes --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer
kubectl auth can-i delete pods --as=system:serviceaccount:sentinel-system:sentinel-sentinel-ai-analyzer -n demo
```

**Expected output:** `yes` (`demo` deployment patch & cluster read-only `nodes`), `no` (`kube-system` patch & `delete pods`).

---

## 6. Deploy Bounded Policies & Real Ride Services in `demo`

```bash
kubectl apply -f infra/k8s/ride-demo-policies.yaml
kubectl apply -f infra/k8s/ride-demo.yaml

for svc in ride-gateway driver-service pricing-service payment-service; do
  kubectl -n demo rollout status "deployment/${svc}" --timeout=120s
done

kubectl -n demo get deploy,pods,svc,remediationpolicies.sentinel.ai
curl -s http://localhost:30081/health
```

**Expected output:** All 4 deployments show `2/2`, 8 pods `Running`, and NodePort gateway `http://localhost:30081/health` returns `{"service":"ride-gateway","status":"ok"}`.

---

## 7. Access Sentinel UI & API via Port-Forwarding

Open two terminals:

```bash
# Terminal 1: Sentinel API (:4000)
kubectl -n sentinel-system port-forward svc/sentinel-sentinel-ai-api 4000:4000

# Terminal 2: Sentinel Dashboard (:3000)
kubectl -n sentinel-system port-forward svc/sentinel-sentinel-ai-dashboard 3000:3000
```

Verify Postgres persistence and real cluster monitoring:

```bash
curl -s http://127.0.0.1:4000/health
curl -s http://127.0.0.1:4000/api/k8s/status | python3 -m json.tool | head -n 30
```

**Expected output:** `"persistence":"postgres"` and `"connected":true,"context":"in-cluster","serverVersion":"v1.36.1"`.

