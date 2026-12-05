# Fault-injection recovery demo

This demo proves the correct infrastructure-healing behavior for a bad
application release:

```text
healthy v1 → deploy broken v2 → CrashLoopBackOff → Sentinel rollback → healthy v1
```

Sentinel does not invent a source-code fix. For a broken release, the safe action
is to return Kubernetes to its last known good Deployment revision.

## Prerequisites

- Docker Desktop or Kind is running.
- `kubectl get nodes` succeeds.
- The analyzer is running on the host with `EXECUTION_MODE=live` and
  `KUBECTL_ENABLED=true` in `apps/analyzer/.env`.
- `SENTINEL_ALLOWED_NAMESPACES` includes `demo`.

## 1. Build and deploy the healthy application

From the repository root:

```powershell
docker build --build-arg APP_VERSION=v1 --build-arg FAULT_MODE=none `
  -t sentinel-demo-app:v1 .\examples\sentinel-demo-app

# Required only when your Kubernetes cluster is Kind.
kind load docker-image sentinel-demo-app:v1 --name sentinel

kubectl apply -f infra/k8s/sentinel-rbac.yaml
kubectl apply -f infra/k8s/sentinel-demo-app.yaml
kubectl rollout status deployment/sentinel-demo-app -n demo --timeout=90s
kubectl get pods -n demo
```

Docker Desktop Kubernetes generally shares locally built images. For Kind, use
the `kind load` command above. Do not publish this intentionally insecure test
image to a public registry.

## 2. Deploy the deliberately broken release

```powershell
docker build --build-arg APP_VERSION=v2-broken --build-arg FAULT_MODE=crash `
  -t sentinel-demo-app:v2-broken .\examples\sentinel-demo-app

# Required only when your Kubernetes cluster is Kind.
kind load docker-image sentinel-demo-app:v2-broken --name sentinel

kubectl set image deployment/sentinel-demo-app app=sentinel-demo-app:v2-broken -n demo
kubectl get pods -n demo -w
```

The new pod exits immediately. Kubernetes shows `CrashLoopBackOff`; this is the
evidence Sentinel uses to choose the `rollback` action.

## 3. Trigger Sentinel recovery

The final production setup uses a SigNoz alert webhook. For a deterministic local
test, send the identical incident through the API:

```powershell
$incident = @{
  title = "sentinel-demo-app crash loop"
  severity = "critical"
  service = "sentinel-demo-app"
  environment = "demo"
  signal = "Kubernetes CrashLoopBackOff after v2 deployment"
} | ConvertTo-Json

$created = Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/incidents `
  -ContentType "application/json" -Body $incident

Start-Sleep -Seconds 12
Invoke-RestMethod "http://localhost:4000/api/incidents/$($created.incident.id)"
```

Expected outcome:

```text
plan.action: rollback
execution.mode: live
verification.healthy: true
incident.status: resolved
```

Kubernetes should show the original `v1` pods becoming ready again:

```powershell
kubectl rollout history deployment/sentinel-demo-app -n demo
kubectl get pods -n demo
```

## 4. Test escalation instead of remediation

Set `PRODUCTION_FREEZE=true` and configure `SLACK_WEBHOOK_URL` or SMTP in
`apps/analyzer/.env`. Trigger the same incident. Sentinel will block the rollback,
mark the incident `blocked`, and send the human escalation. Set the freeze back to
`false` when finished.

## Hook it to SigNoz

In SigNoz, alert when the workload has no ready replicas or when restart count
increases. Configure its webhook notification to:

```text
POST http://host.docker.internal:4000/api/alerts/signoz
```

Set `labels.service_name=sentinel-demo-app` and `labels.environment=demo` in the
alert payload. The API converts the webhook into the same workflow used above.
