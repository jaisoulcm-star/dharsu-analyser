# Self-healing runbook

Sentinel can automate a narrowly scoped Kubernetes recovery in the `demo`
namespace. It does **not** run arbitrary shell commands and must remain in
simulation mode until the local-cluster test below passes.

## Recovery decision path

```text
SigNoz alert → API → Redis job → Analyzer
  → deployment/pod/log/event evidence
  → safety policy → typed kubectl action
  → rollout status + ready-replica verification
  → incident closes or human escalation
```

The analyzer inspects a deployment, matching pods (using its selector `matchLabels`), a short log tail, and recent
warning events. It allows only `scale`, `restart`, or `rollback`, enforces `RemediationPolicy` action/replica bounds, rejects restricted namespaces (`default`, `kube-system`, `production`), and enforces a shared recovery loop guard inside `SENTINEL_ALLOWED_NAMESPACES`. For macOS Docker Desktop Kubernetes commands, see [macOS Kubernetes Setup Guide](macos-k8s-setup.md).

## 1. Simulation test

Keep these values in `apps/analyzer/.env`:

```env
EXECUTION_MODE=simulate
KUBECTL_ENABLED=false
SENTINEL_ALLOWED_NAMESPACES=demo,staging
```

Start the stack, then create an incident:

```powershell
$incident = @{
  title = "Checkout dependency timeout"
  severity = "critical"
  service = "checkout-service"
  environment = "demo"
  signal = "Synthetic local recovery test"
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/incidents `
  -ContentType "application/json" -Body $incident
```

The incident should reach **simulation completed**. It must not report a verified
recovery, execute `kubectl`, or send an escalation.

## 2. Local live-recovery test

Prerequisites: `kubectl get nodes` succeeds and this is a disposable local
cluster—not production.

```powershell
kubectl create namespace demo
kubectl apply -f infra/k8s/sentinel-rbac.yaml
kubectl apply -f infra/k8s/checkout-service.yaml
kubectl get deployment checkout-service -n demo
```

Set these values in `apps/analyzer/.env`:

```env
EXECUTION_MODE=live
KUBECTL_ENABLED=true
PRODUCTION_FREEZE=false
SENTINEL_ALLOWED_NAMESPACES=demo,staging
SENTINEL_RECOVERY_REPLICAS=4
```

Run the analyzer on the host, where it can access your local `kubectl` context:

```powershell
cd apps/analyzer
uv run uvicorn src.main:app --reload --port 8001
```

In a separate terminal, deliberately stop only the local demo workload:

```powershell
kubectl scale deployment checkout-service -n demo --replicas=0
```

Then post the synthetic alert from the simulation step. Sentinel identifies the
unavailable replicas, scales the deployment to four replicas, waits for
`kubectl rollout status`, and confirms the desired replicas are ready:

```powershell
kubectl get deployment checkout-service -n demo
```

The API returns the incident at `GET /api/incidents/:id`; the expected final
status is `resolved` only after the rollout succeeds.

## 3. Slack/email escalation test

Configure at least one channel in `apps/analyzer/.env`:

```env
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
# or SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD,
# ALERT_EMAIL_FROM, and ALERT_EMAIL_TO
```

Set `PRODUCTION_FREEZE=true`, submit the same local incident, and verify that
Sentinel blocks remediation and delivers the configured human escalation. Reset
the freeze to `false` after the test.

## Production readiness gap

The rollout and ready-replica check is real. A production close decision must
also re-query real SigNoz latency, error-rate, and log signals after the action.
That SigNoz tool-call binding remains the next required hardening step; do not
enable autonomous production remediation before it is implemented and reviewed.
