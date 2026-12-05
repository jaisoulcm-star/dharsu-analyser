# Live ride-service recovery demo

This replaces the seeded checkout example with four real Node services in the
`demo` namespace (`infra/k8s/ride-demo.yaml` and policy constraints in `infra/k8s/ride-demo-policies.yaml`):

> For step-by-step **macOS Docker Desktop Kubernetes** setup commands and troubleshooting, see [macOS Kubernetes Setup Guide](macos-k8s-setup.md).

```text
ride-gateway → driver-service
             → pricing-service
             → payment-service
```

Every request records its measured duration and success/failure with Sentinel's
telemetry ingest endpoint. Sentinel calculates a rolling p95 latency and error
rate from those samples. When a service has enough samples and crosses the
critical threshold, the API creates a real incident and sends it to the analyzer.

## 1. Enable live mode for the demo namespace

> Warning: this is a controlled test only. The commands below allow bounded
> remediation in `demo`; they must not be copied to a production namespace
> without reviewing policy, RBAC, approval mode, and recovery limits.

### Helm installation (recommended)

```powershell
helm upgrade sentinel ./charts/sentinel-ai --namespace sentinel-system --reuse-values --set analyzer.executionMode=live --set analyzer.kubectlEnabled=true --set 'rbac.allowedNamespaces[0]=demo'
kubectl rollout status deployment/sentinel-sentinel-ai-analyzer -n sentinel-system --timeout=90s
```

This grants the analyzer only the chart's namespace-scoped permissions for the
`demo` namespace. The configured recovery target is four replicas.

### Local API/analyzer development

If the API runs on your host at port `4000` and the analyzer runs through
`uvicorn`, set `apps/analyzer/.env` as follows, then restart the analyzer:

```env
EXECUTION_MODE=live
KUBECTL_ENABLED=true
SENTINEL_ALLOWED_NAMESPACES=demo
SENTINEL_TELEMETRY_ENABLED=true
SENTINEL_API_URL=http://localhost:4000
SENTINEL_P95_SLO_MS=2500
SENTINEL_ERROR_RATE_SLO=5
```

For Docker Desktop Kubernetes, update the ride ConfigMap endpoint to the host
API and restart the ride deployments:

```powershell
kubectl create configmap ride-demo-config -n demo --from-literal=SENTINEL_TELEMETRY_URL='http://host.docker.internal:4000/api/telemetry/ingest' --dry-run=client -o yaml | kubectl apply -f -
kubectl rollout restart deployment/ride-gateway deployment/driver-service deployment/pricing-service deployment/payment-service -n demo
```

## 2. Build and deploy the services

```powershell
cd "C:\Hackathon\Adoption AI"
corepack pnpm --filter @sentinel/ride-services build
docker build -f apps/ride-services/Dockerfile -t sentinel-ride-service:v3 .
kubectl apply -f infra/k8s/ride-demo.yaml
kubectl rollout status deployment/ride-gateway -n demo --timeout=90s
kubectl get pods -n demo -l app.kubernetes.io/part-of=sentinel-ride-demo
```

`ride-gateway` is exposed through Docker Desktop Kubernetes on
`http://localhost:30081`.

## 3. Generate real concurrent traffic

```powershell
$env:RIDE_API_URL = "http://localhost:30081"
$env:CONCURRENCY = "2"
$env:DURATION_SECONDS = "180"
$env:REQUEST_INTERVAL_MS = "350"
node scripts/ride-load-test.mjs
```

The script sends concurrent ride requests to the gateway. The dashboard should
show `ride-gateway`, `driver-service`, `pricing-service`, and `payment-service`
with measured p95 latency, error rate, and request count.

## 4. Test automatic recovery

Stop only the driver deployment while the load script is running:

```powershell
kubectl scale deployment driver-service -n demo --replicas=0
```

The gateway then records real failed calls to `driver-service`. After at least
12 samples, Sentinel creates an incident automatically. The analyzer observes
the zero-replica deployment, selects `scale`, restores it to the configured
recovery replica count, and waits for the rollout to become ready.

Watch the result:

```powershell
# If Sentinel is deployed with Helm, first run this in another terminal:
# kubectl -n sentinel-system port-forward svc/sentinel-sentinel-ai-api 4000:4000
Invoke-RestMethod http://localhost:4000/api/incidents | ConvertTo-Json -Depth 8
kubectl get deployment driver-service -n demo
kubectl get pods -n demo -l app=driver-service
```

Expected result:

```text
plan.action: scale
execution.mode: live
verification.healthy: true
status: resolved
driver-service: 4/4 ready
```

The Dashboard no longer seeds a fake incident. It starts empty and populates
only after real ride-service telemetry reaches the API.

## Heartbeats and timestamps

Each ride-service pod sends a lightweight health heartbeat every ten seconds.
This keeps the Observability view populated when no concurrent traffic test is
running. Heartbeats are deliberately excluded from p95 latency, error-rate, and
request-count calculations, so only real customer-style ride requests affect an
SLO alert.

The dashboard shows a `last seen` timestamp for every service and a timestamp
for every incident workflow stage. If a previously registered service has no
heartbeat for 25 seconds, Sentinel creates a `heartbeat missing` incident and
the analyzer can restore a zero-replica deployment without any load generator.

## Telemetry endpoint note

The committed ride-demo manifest assumes Sentinel was installed through the
Helm chart. Pods post to the internal Kubernetes API Service:

```text
http://sentinel-sentinel-ai-api.sentinel-system.svc.cluster.local:4000/api/telemetry/ingest
```

That address works from any Pod in the cluster and is the recommended setup for
Docker Desktop, Kind, and remote clusters. If you run the Sentinel API directly
on your host instead of installing the Helm chart, set the ConfigMap endpoint
to `http://host.docker.internal:4000/api/telemetry/ingest` on Docker Desktop,
then restart the ride deployments.

## Approval mode, reports, and persistence

Sentinel has two remediation modes, configured from **Settings** in the
dashboard and persisted in the local Postgres container:

- **Autonomous** (default): after the safety policy passes, Sentinel can run a
  bounded `scale`, `restart`, or `rollback` in an allowed namespace.
- **Approval required**: Sentinel still collects Kubernetes and telemetry
  evidence and builds the plan, but it does not invoke `kubectl`. The Command
  Center shows **Approve safe action** and **Reject** controls.

To test approval mode without using an unsafe action:

1. Open `http://localhost:3000/#settings` and turn **Autonomous safe
   remediation** off.
2. Start the load generator from step 3 above and scale `driver-service` to
   zero replicas.
3. The incident reaches **awaiting approval** after investigation. Confirm in
   the workflow that no Execute action has completed.
4. Select **Approve safe action** in the Command Center. Sentinel performs the
   already validated, scoped action and verifies the rollout.
5. After a verified recovery, open **Reports**. The report is retained across
   API restarts and includes the failure, evidence, action, before/after
   Kubernetes state, detection/recovery timing, prevention recommendation, and
   safety record.

Choose **Reject** instead to verify that no Kubernetes command runs; Sentinel
stores a report marked for human follow-up.

The API automatically creates the Postgres tables on startup. Verify durable
storage with:

```powershell
Invoke-RestMethod http://localhost:4000/health
Invoke-RestMethod http://localhost:4000/api/reports | ConvertTo-Json -Depth 8
```

`/health` should report `persistence: postgres`. If it reports
`memory-fallback`, start the project infrastructure with `npm.cmd run
infra:up`, then restart the API.
