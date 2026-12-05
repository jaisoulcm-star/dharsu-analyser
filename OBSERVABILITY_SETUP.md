# Project Sentinel — Live Observability Setup Guide

## 1. Prerequisites
- macOS Apple Silicon (or Linux/Windows) with Docker Desktop Kubernetes enabled (`docker-desktop`, Kubernetes v1.36.1+)
- `kubectl` and `helm` installed and pointing to `docker-desktop`
- Local container images built cleanly:

```bash
npm --prefix apps/ride-services run build
docker build -t sentinel-ride-service:v3 -f apps/ride-services/Dockerfile .
docker build -t sentinel-ai/api:local -f apps/api/Dockerfile .
docker build -t sentinel-ai/analyzer:local -f apps/analyzer/Dockerfile apps/analyzer
docker build -t sentinel-ai/dashboard:local -f apps/dashboard/Dockerfile .
```

## 2. Create Monitoring Namespace & Grafana Admin Secret (No Hardcoded Credentials)

```bash
kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f -
kubectl create secret generic sentinel-grafana-admin -n monitoring \
  --from-literal=admin-user=admin \
  --from-literal=admin-password="$(openssl rand -hex 12)"
```

Retrieve the password later when logging into Grafana:

```bash
kubectl get secret sentinel-grafana-admin -n monitoring -o jsonpath='{.data.admin-password}' | base64 -d; echo
```

## 3. Deploy Sentinel + Observability Stack via Helm

If `sentinel-postgres` already exists in `sentinel-system` (re-upgrade):

```bash
helm upgrade --install sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --create-namespace \
  --set postgres.existingSecret=sentinel-postgres \
  --set analyzer.executionMode=live \
  --set analyzer.kubectlEnabled=true \
  --set analyzer.recoveryReplicas=4 \
  --set analyzer.verificationSettleSeconds=20 \
  --set 'rbac.allowedNamespaces[0]=demo'
```

*(Note the single quotes around `'rbac.allowedNamespaces[0]=demo'` so `zsh` does not attempt filename globbing.)*

For a brand-new installation without an existing `sentinel-postgres` secret, set `--set postgres.password='<STRONG_DB_PASSWORD>'` instead of `--set postgres.existingSecret=sentinel-postgres`.

## 4. Deploy Ride-Booking Workloads & RemediationPolicies

```bash
kubectl apply -f infra/k8s/ride-demo.yaml
kubectl apply -f infra/k8s/ride-demo-policies.yaml
```

## 5. Verify Running Pods Across All Namespaces

```bash
kubectl get pods -n monitoring
kubectl get pods -n sentinel-system
kubectl get pods -n demo
```

Expected services and ports:
- **Ride Gateway:** `http://localhost:30081` (`NodePort 30081`)
- **Prometheus UI & API:** `http://localhost:30090` (`NodePort 30090`)
- **Grafana Dashboards:** `http://localhost:30300` (`NodePort 30300`, provisioned datasources: `Prometheus`, `Loki`, `Tempo`)
- **Sentinel Dashboard:** `kubectl port-forward -n sentinel-system svc/sentinel-sentinel-ai-dashboard 3000:3000` → `http://localhost:3000`
- **Sentinel API:** `kubectl port-forward -n sentinel-system svc/sentinel-sentinel-ai-api 4000:4000` → `http://localhost:4000`

## 6. Persistent Storage & Retention Configuration

By default (`charts/sentinel-ai/values.yaml`), `observability.stack.persistence.enabled` is `false` with bounded `emptyDir` volumes and `24h` retention (`observability.stack.retention: 24h`) to keep Docker Desktop laptop memory and disk usage low. To enable PVCs using the default cluster StorageClass, add:

```bash
--set observability.stack.persistence.enabled=true
```

