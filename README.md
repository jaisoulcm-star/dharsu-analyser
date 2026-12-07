# Sentinel: Lightweight ML Prediction

Sentinel is a small software-based service predictor. It uses request and
resource telemetry to flag unusual behavior and estimate when a metric may
cross its limit. It runs on a regular CPU and needs no GPU, model download, or
hosted AI key.

## Run locally

Requirements: Node.js 20+ and pnpm via Corepack.

```sh
corepack enable
corepack pnpm install
[ -f .env ] || cp .env.example .env
corepack pnpm dev
```

Open [http://localhost:3000](http://localhost:3000), then select the default
**ML prediction: rising latency** simulation. The dashboard displays the
current metric, recent baseline, and estimated time to its limit. Stop the
simulation from the dashboard when finished.

The default run uses in-memory storage. PostgreSQL, Redis, Python, Kubernetes,
Ollama, hosted AI keys, and OpenTelemetry exporters are not required. The
history has time and sample limits and clears when the API restarts. Recovery
is disabled for live clusters by default; simulations only generate sample
telemetry.

## Send telemetry

Post one sample to `POST http://localhost:4000/api/telemetry/ingest`:

```json
{
  "service": "checkout-service",
  "namespace": "demo",
  "latencyMs": 184,
  "success": true,
  "status": 200,
  "kind": "request"
}
```

Sentinel compares recent values with a rolling median/MAD baseline and fits a
small linear trend to recent samples. This is lightweight statistical
prediction; it does not load neural-network weights. See
[`docs/lightweight-prediction.md`](docs/lightweight-prediction.md) for details.

## Optional integrations

Persistence, external observability, the Python analyzer, and controlled
Kubernetes recovery remain optional. They add services and memory use, so they
are not part of the default prediction run. Start with
[`docs/open-source-install.md`](docs/open-source-install.md) if you need those
integrations.
