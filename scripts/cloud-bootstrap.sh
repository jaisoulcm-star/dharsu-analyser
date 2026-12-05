#!/usr/bin/env bash
# Idempotent cloud deployment bootstrap for Sentinel AI (EKS / GKE / AKS / k3s).
# Generates cluster secrets from .env.cloud, applies CRDs/RBAC, and installs/upgrades
# the Sentinel AI Helm release with safe defaults.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${1:-${ROOT_DIR}/.env.cloud}"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE — copy .env.cloud.example to .env.cloud and fill it in."
  exit 1
fi

command -v kubectl >/dev/null || { echo "kubectl is required."; exit 1; }
command -v helm >/dev/null || { echo "helm is required."; exit 1; }

set -a
# shellcheck source=/dev/null
. "$ENV_FILE"
set +a

NS="${SENTINEL_NAMESPACE:-sentinel-system}"
RELEASE="${SENTINEL_RELEASE:-sentinel}"
ALLOWED_NS="${ALLOWED_NAMESPACES:-demo}"

echo "==> Ensuring namespace '${NS}' and target namespaces '${ALLOWED_NS}'"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
IFS=',' read -ra TARGET_NS_ARRAY <<< "$ALLOWED_NS"
for target_ns in "${TARGET_NS_ARRAY[@]}"; do
  kubectl create namespace "$target_ns" --dry-run=client -o yaml | kubectl apply -f -
done

echo "==> Provisioning runtime secrets in '${NS}'"
kubectl -n "$NS" create secret generic sentinel-cloud-llm \
  --from-literal=llm-api-key="${LLM_API_KEY:-}" \
  --from-literal=signoz-api-key="${SIGNOZ_API_KEY:-}" \
  --from-literal=slack-webhook-url="${SLACK_WEBHOOK_URL:-}" \
  --dry-run=client -o yaml | kubectl apply -f -

HELM_ARGS=(
  upgrade --install "$RELEASE" "${ROOT_DIR}/charts/sentinel-ai"
  --namespace "$NS"
  --set "api.image.repository=${API_IMAGE_REPOSITORY:-ghcr.io/sentinel-ai/sentinel-api}"
  --set "api.image.tag=${IMAGE_TAG:-0.1.0}"
  --set "analyzer.image.repository=${ANALYZER_IMAGE_REPOSITORY:-ghcr.io/sentinel-ai/sentinel-analyzer}"
  --set "analyzer.image.tag=${IMAGE_TAG:-0.1.0}"
  --set "dashboard.image.repository=${DASHBOARD_IMAGE_REPOSITORY:-ghcr.io/sentinel-ai/sentinel-dashboard}"
  --set "dashboard.image.tag=${IMAGE_TAG:-0.1.0}"
  --set "analyzer.executionMode=${EXECUTION_MODE:-simulate}"
  --set "analyzer.kubectlEnabled=${KUBECTL_ENABLED:-false}"
  --set "analyzer.llm.provider=${LLM_PROVIDER:-auto}"
  --set "analyzer.llm.baseUrl=${LLM_BASE_URL:-}"
  --set "analyzer.llm.model=${LLM_MODEL:-}"
  --set "analyzer.llm.fallbackModel=${LLM_FALLBACK_MODEL:-}"
  --set "analyzer.llm.existingSecret=sentinel-cloud-llm"
  --set "analyzer.signoz.mcpUrl=${SIGNOZ_MCP_URL:-}"
  --set "rbac.allowedNamespaces={${ALLOWED_NS}}"
)

if [ -n "${EXTERNAL_DATABASE_URL:-}" ]; then
  kubectl -n "$NS" create secret generic sentinel-cloud-db \
    --from-literal=database-url="$EXTERNAL_DATABASE_URL" \
    --dry-run=client -o yaml | kubectl apply -f -
  HELM_ARGS+=(
    --set "postgres.enabled=false"
    --set "externalDatabase.enabled=true"
    --set "externalDatabase.existingSecret=sentinel-cloud-db"
  )
else
  PGPASS="${POSTGRES_PASSWORD:-}"
  if [ -z "$PGPASS" ]; then
    PGPASS="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-28)"
  fi
  kubectl -n "$NS" create secret generic sentinel-postgres \
    --from-literal=password="$PGPASS" \
    --dry-run=client -o yaml | kubectl apply -f -
  HELM_ARGS+=(--set "postgres.existingSecret=sentinel-postgres")
fi

if [ -n "${EXTERNAL_REDIS_URL:-}" ]; then
  kubectl -n "$NS" create secret generic sentinel-cloud-redis \
    --from-literal=redis-url="$EXTERNAL_REDIS_URL" \
    --dry-run=client -o yaml | kubectl apply -f -
  HELM_ARGS+=(
    --set "redis.enabled=false"
    --set "externalRedis.enabled=true"
    --set "externalRedis.existingSecret=sentinel-cloud-redis"
  )
fi

if [ "${INGRESS_ENABLED:-false}" = "true" ]; then
  HELM_ARGS+=(
    --set "ingress.enabled=true"
    --set "ingress.host=${INGRESS_HOST:-sentinel.example.com}"
    --set "ingress.className=${INGRESS_CLASS:-nginx}"
  )
  if [ -n "${TLS_SECRET_NAME:-}" ]; then
    HELM_ARGS+=(
      --set "ingress.tls[0].secretName=${TLS_SECRET_NAME}"
      --set "ingress.tls[0].hosts[0]=${INGRESS_HOST:-sentinel.example.com}"
    )
  fi
fi

echo "==> Running Helm upgrade --install"
helm "${HELM_ARGS[@]}" --wait --timeout 5m

echo "==> Rollout status:"
kubectl -n "$NS" get pods,svc

