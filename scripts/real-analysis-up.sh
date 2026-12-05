#!/usr/bin/env bash
# Bring up Sentinel with REAL analysis against the local Kubernetes cluster.
#
# - Derives ./kubeconfig.real from ~/.kube/config (server -> host.docker.internal,
#   insecure-skip-tls-verify for local Docker Desktop).
# - Port-forwards Loki (3100) and Tempo (3200) from the monitoring namespace.
# - Starts analyzer (live mode) + api with the real overlay.
set -euo pipefail

KUBECONFIG_SRC="${KUBECONFIG:-$HOME/.kube/config}"
OUT="kubeconfig.real"

if [[ ! -f "$KUBECONFIG_SRC" ]]; then
  echo "ERROR: kubeconfig not found at $KUBECONFIG_SRC" >&2
  exit 1
fi

echo "==> Deriving $OUT from $KUBECONFIG_SRC"
python3 - "$KUBECONFIG_SRC" "$OUT" <<'PY'
import re, sys
src = open(sys.argv[1]).read()
src = re.sub(r'server:\s*https?://127\.0\.0\.1:6443',
             'server: https://host.docker.internal:6443', src)
src = re.sub(r'\n\s*certificate-authority-data:.*', '', src)
if 'insecure-skip-tls-verify' not in src:
    src = re.sub(r'(\n\s*server:\s*https://host\.docker\.internal:6443)',
                 r'\1\n    insecure-skip-tls-verify: true', src, count=1)
open(sys.argv[2], 'w').write(src)
print("    wrote", sys.argv[2])
PY

echo "==> Port-forwarding Loki (3100) and Tempo (3200) from monitoring"
pkill -f "port-forward svc/loki" 2>/dev/null || true
pkill -f "port-forward svc/tempo" 2>/dev/null || true
kubectl -n monitoring port-forward svc/loki 3100:3100 >/tmp/pf-loki.log 2>&1 &
kubectl -n monitoring port-forward svc/tempo 3200:3200 >/tmp/pf-tempo.log 2>&1 &
sleep 3

echo "==> Starting analyzer (live) + api with real overlay"
docker compose -f docker-compose.dev.yml -f docker-compose.real.yml up -d analyzer api

echo "==> Done. Dashboard: http://localhost:3000"
echo "    Verify: docker compose -f docker-compose.dev.yml -f docker-compose.real.yml logs analyzer --tail=20"