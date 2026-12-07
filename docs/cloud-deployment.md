# Cloud Deployment Guide

Adoption AI supports production cloud deployment on **AWS EKS**, **GCP GKE**,
**Azure AKS**, **k3s**, and single-VM Docker Compose hosts.

## Architecture & Security Hardening

- **Multi-arch container images (`linux/amd64` + `linux/arm64`)**: `apps/analyzer/Dockerfile`
  automatically selects `kubectl` for `TARGETARCH` with SHA256 checksum
  verification and runs all services (`api`, `analyzer`, `dashboard`) as non-root users.
- **Managed database & cache**: Helm supports AWS RDS / GCP Cloud SQL / Azure
  PostgreSQL (`externalDatabase`) and ElastiCache / Memorystore (`externalRedis`),
  or bundled Postgres with `Recreate` upgrade strategy to avoid RWO PVC deadlocks.
- **NetworkPolicy isolation**: enables API-only access to Postgres/Redis and
  denies analyzer egress to cloud instance metadata (`169.254.169.254/32`).
- **TLS Ingress & Autoscaling**: supports TLS certificates (`cert-manager`),
  HorizontalPodAutoscalers, and PodDisruptionBudgets (`charts/sentinel-ai/values-cloud.yaml`).

## Option 1: One-Command Cloud Bootstrap (Helm)

1. Copy `.env.cloud.example` to `.env.cloud` and fill in your registry images,
   LLM credentials, and optional managed database URL:

   ```bash
   [ -f .env.cloud ] || cp .env.cloud.example .env.cloud
   ```

2. Run the idempotent bootstrap script:

   ```bash
   ./scripts/cloud-bootstrap.sh
   ```

## Option 2: Helm with Managed Cloud DB & TLS (`values-cloud.yaml`)

```bash
kubectl create namespace sentinel-system

kubectl -n sentinel-system create secret generic sentinel-cloud-db \
  --from-literal=database-url='postgresql://sentinel:STRONG_PASS@rds-host:5432/sentinel?sslmode=require'

kubectl -n sentinel-system create secret generic sentinel-cloud-llm \
  --from-literal=llm-api-key='sk-...' \
  --from-literal=signoz-api-key='' \
  --from-literal=slack-webhook-url=''

helm upgrade --install sentinel ./charts/sentinel-ai \
  --namespace sentinel-system \
  -f ./charts/sentinel-ai/values-cloud.yaml \
  --set 'rbac.allowedNamespaces[0]=payments' \
  --set ingress.host=sentinel.example.com
```

### AWS EKS Notes
- Use AWS Secrets Manager / External Secrets Operator to populate `sentinel-cloud-db` and `sentinel-cloud-llm`.
- For Amazon Bedrock (`LLM_PROVIDER=bedrock`), attach an IRSA role to the `sentinel-sentinel-ai-analyzer` ServiceAccount (`bedrock:InvokeModel`).
- Keep `networkPolicy.analyzerEgressDenyCIDRs` blocking `169.254.169.254/32` unless IMDS is explicitly required.

### GCP GKE & Azure AKS Notes
- Set `postgres.storageClass=standard-rwo` (GKE) or `managed-csi` (AKS) if using bundled Postgres instead of Cloud SQL / Azure PostgreSQL.
- For Google Gemini (native REST v1beta, recommended), set:
  - `analyzer.llm.provider=gemini`
  - `analyzer.llm.model=gemini-2.5-flash`
  - Secret key `GEMINI_API_KEY` (never baked into frontend bundles)
- Or for Google Gemini via OpenAI-compatible API, set:
  - `analyzer.llm.provider=openai`
  - `analyzer.llm.baseUrl=https://generativelanguage.googleapis.com/v1beta/openai`
  - `analyzer.llm.model=gemini-2.5-flash`

### Private Clusters (Tailscale Funnel)
- Apply `infra/cloud/ingress-tailscale.yaml` when running behind NAT/private VPCs to receive SigNoz webhooks over HTTPS without public load balancers.

## Option 3: Production Docker Compose (Cloud VM)

```bash
[ -f .env ] || cp .env.example .env
# Set POSTGRES_PASSWORD, GEMINI_API_KEY (or LLM_PROVIDER/LLM_API_KEY), SENTINEL_API_KEY in .env
docker compose -f docker-compose.prod.yml up -d --build
```

## Database Backup, Recovery & Release Rollback

### Managed & Bundled PostgreSQL Backups
- **AWS RDS / GCP Cloud SQL / Azure Flexible Server**: Enable automated daily backups with 7-day retention and point-in-time recovery (PITR) before switching `EXECUTION_MODE=live`.
- **Logical Dump (portable across clusters)**:
  ```bash
  pg_dump --format=custom --no-owner --dbname="$DATABASE_URL" > sentinel-backup-$(date +%Y%m%d).dump
  ```
- **Restore & Verify**:
  ```bash
  pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" sentinel-backup-YYYYMMDD.dump
  ```
- **Bundled PVC Snapshot (Kubernetes CSI)**: Create a `VolumeSnapshot` targeting the `sentinel-postgres` PVC before chart upgrades; the bundled StatefulSet uses `Recreate` strategy (`charts/sentinel-ai/values-cloud.yaml`) so old pods release RWO volumes cleanly.

### Deployment Rollback Strategy
- **Helm release rollback**:
  ```bash
  helm history sentinel -n sentinel-system
  helm rollback sentinel <REVISION> -n sentinel-system --wait
  ```
- **Kubernetes workload rollback**:
  ```bash
  kubectl -n sentinel-system rollout undo deployment/sentinel-api
  kubectl -n sentinel-system rollout undo deployment/sentinel-analyzer
  kubectl -n sentinel-system rollout status deployment/sentinel-analyzer
  ```

### External Prerequisites Required for Live Cloud Rollout
To deploy beyond local sandbox validation, supply:
1. A reachable Kubernetes cluster (`kubeconfig` context for EKS/GKE/AKS/k3s) or cloud VM with Docker Engine.
2. Installed `helm` v3 CLI and container registry push credentials (`ghcr.io`, ECR, GAR, or ACR).
3. Runtime secrets (`GEMINI_API_KEY` or `LLM_API_KEY`, `DATABASE_URL` / `POSTGRES_PASSWORD`, `SENTINEL_API_KEY`, `SIGNOZ_API_KEY`).

## CI/CD & Multi-Arch Releases

- `.github/workflows/ci.yml` runs TypeScript typecheck/tests, Next.js build, Python analyzer unit tests + offline diagnosis evaluation (`--strict`), and Helm lint/template checks.
- `.github/workflows/release.yml` builds and pushes multi-arch (`amd64` + `arm64`) images and packages/pushes the OCI Helm chart to GHCR on `v*` tags.

