# Installing Sentinel AI for any Kubernetes application

Sentinel AI is an action plane for SigNoz and OpenTelemetry. It does not replace
SigNoz dashboards; it consumes telemetry and Kubernetes evidence to create a
bounded, auditable recovery workflow.

## 1. Build and publish the three images

```bash
docker build -f apps/api/Dockerfile -t ghcr.io/YOUR_ORG/sentinel-api:0.1.0 .
docker build -f apps/analyzer/Dockerfile -t ghcr.io/YOUR_ORG/sentinel-analyzer:0.1.0 apps/analyzer
docker build -f apps/dashboard/Dockerfile -t ghcr.io/YOUR_ORG/sentinel-dashboard:0.1.0 .
docker push ghcr.io/YOUR_ORG/sentinel-api:0.1.0
docker push ghcr.io/YOUR_ORG/sentinel-analyzer:0.1.0
docker push ghcr.io/YOUR_ORG/sentinel-dashboard:0.1.0
```

For Docker Desktop Kubernetes, use the chart's default local tags instead:

```bash
docker build -f apps/api/Dockerfile -t sentinel-ai/api:local .
docker build -f apps/analyzer/Dockerfile -t sentinel-ai/analyzer:local apps/analyzer
docker build -f apps/dashboard/Dockerfile -t sentinel-ai/dashboard:local .
```

## 2. Install with Helm

```bash
kubectl create namespace sentinel-system
kubectl -n sentinel-system create secret generic sentinel-postgres \
  --from-literal=password='replace-with-a-long-random-password'

helm install sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set api.image.repository=ghcr.io/YOUR_ORG/sentinel-api \
  --set api.image.tag=0.1.0 \
  --set analyzer.image.repository=ghcr.io/YOUR_ORG/sentinel-analyzer \
  --set analyzer.image.tag=0.1.0 \
  --set dashboard.image.repository=ghcr.io/YOUR_ORG/sentinel-dashboard \
  --set dashboard.image.tag=0.1.0 \
  --set postgres.existingSecret=sentinel-postgres
```

The dashboard browser bundle contains no API host. It sends requests to its own
`/api` path, and a server-side proxy uses the private Kubernetes API Service.
This works with either a dashboard-only Service or the chart's optional Ingress,
without CORS configuration or a build-time `NEXT_PUBLIC_API_URL`.

The default is **simulation mode** and is safe for a new cluster. It collects
evidence and creates reports but will not invoke `kubectl` for remediation.

## 3. Integrate an application

Any application can work with Sentinel in either mode:

1. **Kubernetes-only:** Sentinel can inspect Deployments, Pods, rollout state,
   warning events, and heartbeat loss. No application source change is needed
   for these infrastructure signals.
2. **SigNoz + OpenTelemetry:** instrument the service with OpenTelemetry and
   send its traces, metrics, and logs to SigNoz. Configure SigNoz alerts to
   call Sentinel's `/api/alerts/signoz` webhook.
3. **Live Sentinel SLO telemetry:** optionally post request outcomes to
   `/api/telemetry/ingest`. This powers Sentinel's rolling p95, error-rate,
   Apdex, and request-rate charts.

The optional telemetry request is intentionally small and language-neutral:

```json
{
  "service": "checkout-service",
  "namespace": "payments",
  "latencyMs": 184,
  "success": true,
  "status": 200,
  "kind": "request"
}
```

Pods can also send a `kind: "heartbeat"` payload every few seconds. Heartbeats
prove connectivity but are not counted as customer requests or used to improve
SLO metrics.

## 4. Declare a safety policy

Install a namespaced `RemediationPolicy` beside the workload:

```bash
kubectl apply -f examples/nodejs-service/remediation-policy.yaml
```

The policy only narrows Sentinel's global safety boundary. It can restrict the
actions available to a deployment and clamp scale recovery limits; it cannot
grant shell access, cross-namespace access, or an action outside scale, restart,
and rollback.

## 5. Enable live recovery only after review

Use a team-owned namespace and a service account with the chart-provided
namespaced RBAC. Then explicitly enable both settings:

```bash
helm upgrade sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set analyzer.executionMode=live \
  --set analyzer.kubectlEnabled=true \
  --set 'rbac.allowedNamespaces[0]=payments'
```

Set Sentinel's dashboard to **Approval required** first. An operator can review
the evidence and plan before allowing the bounded Kubernetes action. Sentinel
always verifies rollout health and fresh telemetry before closure; failure is
recorded and escalated rather than silently marked resolved.

## Production checklist

- Put dashboard approval and settings routes behind authentication and RBAC.
- Restrict CORS to the dashboard origin.
- Put Postgres credentials, SigNoz keys, Slack webhooks, and SMTP credentials in
  a secret manager. Set `postgres.existingSecret`; do not place passwords in
  `values.yaml` or `--set` arguments.
- Validate SigNoz webhook signatures at an API gateway or in Sentinel.
- Start with one non-production namespace and approval-required mode.
- Review stored post-incident reports and Kubernetes audit logs regularly.
