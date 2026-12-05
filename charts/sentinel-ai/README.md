# Sentinel AI Helm chart

This chart installs Sentinel API, analyzer, dashboard, Postgres, Redis,
namespace-scoped RBAC, and the `RemediationPolicy` CRD.

```bash
# Docker Desktop Kubernetes uses images built into the local Docker daemon.
docker build -f apps/api/Dockerfile -t sentinel-ai/api:local .
docker build -f apps/analyzer/Dockerfile -t sentinel-ai/analyzer:local apps/analyzer
docker build -f apps/dashboard/Dockerfile -t sentinel-ai/dashboard:local .

kubectl create namespace sentinel-system
kubectl -n sentinel-system create secret generic sentinel-postgres \
  --from-literal=password='use-a-random-password-here'

helm install sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set postgres.existingSecret=sentinel-postgres
```

For a remote registry, override the three `*.image.repository` and `*.image.tag`
values after pushing your own images. The dashboard no longer needs a public API
URL at image-build time: browser calls stay on the dashboard origin and its
server-side `/api` route proxies to the API service.

The chart starts in simulation mode. A real cluster owner must explicitly enable
both controls and narrow the namespace list:

```bash
helm upgrade sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  --set analyzer.executionMode=live \
  --set analyzer.kubectlEnabled=true \
  --set 'rbac.allowedNamespaces[0]=payments'
```

The chart refuses to install until a Postgres secret is supplied. Prefer
`postgres.existingSecret` over `--set postgres.password`, so credentials are not
stored in Helm values or terminal history.
