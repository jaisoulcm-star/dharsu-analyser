#dharsu-analys

> An open-source, safety-first SRE control plane for Kubernetes. Sentinel turns live observability signals into an auditable recovery workflow: **observe -> investigate -> plan -> validate -> heal -> verify -> report**.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-ready-326CE5?logo=kubernetes&logoColor=white)](charts/sentinel-ai)
[![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-instrumented-000000?logo=opentelemetry)](https://opentelemetry.io/)

Sentinel is designed to work **with** SigNoz, Grafana, Prometheus, and OpenTelemetry. Those tools collect and visualize telemetry; Sentinel adds the incident, safety, remediation, verification, and post-incident workflow.

## Why Sentinel?

Modern observability platforms can tell you that latency or errors are rising. During an incident, an operator still needs answers:

- Which service is affected and what evidence supports that conclusion?
- Is the cause an application problem, a dependency problem, or Kubernetes state?
- Is a proposed action safe, scoped, and reversible?
- Did the Kubernetes rollout actually recover, and did customer telemetry improve?
- What happened after the incident, and how can it be prevented next time?

Sentinel answers those questions through a visible, persisted agent workflow. It never turns an AI response into an arbitrary shell command.

## Features

- **Grafana-style observability workspace**: service health, request rate, p50/p95/p99 latency, error rate, Apdex, live signals, operation tables, timestamps, and trace links.
- **Real-time incident workflow**: Observe, Investigate, Plan, Validate, Execute, Verify, and Report stages are visible in the dashboard.
- **Safe Kubernetes recovery**: only `scale`, `restart`, and `rollback` are supported; actions are namespace-scoped, allowlisted, and reversible.
- **Autonomous or approval-required modes**: let Sentinel execute a policy-approved action automatically, or require an operator to approve it.
- **Verification before closure**: a rollout must be healthy and fresh telemetry/heartbeats must show recovery before an incident becomes resolved.
- **Persistent post-incident reports**: incident evidence, action, before/after replicas, recovery timing, prevention advice, and safety decisions are stored in Postgres.
- **SigNoz integration**: OpenTelemetry traces/metrics, SigNoz alert webhooks, MCP-based telemetry discovery, and deep links to traces.
- **Reference ride-booking workload**: four real Kubernetes services and a paced load generator demonstrate detection and self-healing without seeded dashboard data.

## Architecture

```text
Instrumented application / SigNoz alerts / Kubernetes state
                         |
                         v
                 Sentinel API (Fastify)
       telemetry ingest, incidents, persistence, live updates
                         |
                         v
          Sentinel Analyzer (FastAPI agent workflow)
 Observe -> Investigate -> Plan -> Validate -> Execute -> Verify -> Report
                         |
                         v
       namespace-scoped Kubernetes Role + RemediationPolicy
                         |
                         v
          Sentinel dashboard (Next.js) and post-incident reports
```

## Quick start: local development

### Prerequisites

- Node.js 22+ and Corepack
- Python 3.11+ and [uv](https://docs.astral.sh/uv/)
- Docker Desktop with at least 4 GB memory
- Optional but recommended: Docker Desktop Kubernetes, `kubectl`, and Helm
- Optional for SigNoz integration: SigNoz Foundry (`foundryctl`)

### 1. Clone and configure

```powershell
git clone https://github.com/YOUR_GITHUB_USERNAME/sentinel-ai.git
cd sentinel-ai
corepack enable
corepack pnpm install
Copy-Item .env.example .env
Copy-Item apps/analyzer/.env.example apps/analyzer/.env
```

The defaults are deliberately safe: `EXECUTION_MODE=simulate` and `KUBECTL_ENABLED=false`.
For a no-key local GenAI setup with Ollama, see [Local Ollama setup](docs/local-ollama-setup.md).
For the recorded zero-replica demo, see [Demo walkthrough](docs/demo-walkthrough.md).

### 2. Start Postgres and Redis

```powershell
corepack pnpm infra:up
```

### 3. Start the API and dashboard

```powershell
corepack pnpm dev
```

### 4. Start the analyzer in a second terminal

```powershell
cd apps/analyzer
uv sync
uv run uvicorn src.main:app --reload --port 8001
```

Open the dashboard at [http://localhost:3000](http://localhost:3000). The API health endpoint is [http://localhost:4000/health](http://localhost:4000/health).

### Run everything in containers

```powershell
docker compose -f docker-compose.dev.yml up --build
```

This starts the dashboard on `3000`, API on `4000`, analyzer on `8001`, Postgres on `5432`, and Redis on `6379`.

## Add SigNoz

Sentinel works without a hosted observability provider for the local ride demo, but SigNoz is the recommended telemetry source for production-style use.

```powershell
foundryctl cast -f casting.yaml
```

This starts SigNoz at `http://localhost:8080`, OTLP at ports `4317`/`4318`, and the SigNoz MCP service at `8000`. Create a SigNoz service account key, then set `SIGNOZ_API_KEY` only in `.env` and `apps/analyzer/.env`; never expose it to the browser.

Configure a SigNoz alert webhook to call:

```text
POST http://HOST:4000/api/alerts/signoz
```

See [SigNoz integration and dashboard guide](docs/observability-guide.md) for a Grafana-style workflow and alert mapping.

## Kubernetes installation

The Helm chart is the recommended installation path. It deploys the API, analyzer, dashboard, Postgres, Redis, namespace-scoped RBAC, and `RemediationPolicy` CRD.

### Docker Desktop Kubernetes

```powershell
docker build -f apps/api/Dockerfile -t sentinel-ai/api:local .
docker build -f apps/analyzer/Dockerfile -t sentinel-ai/analyzer:local apps/analyzer
docker build -f apps/dashboard/Dockerfile -t sentinel-ai/dashboard:local .

kubectl create namespace sentinel-system
kubectl -n sentinel-system create secret generic sentinel-postgres --from-literal=password='replace-this-with-a-long-random-password'

helm upgrade --install sentinel ./charts/sentinel-ai --namespace sentinel-system --set postgres.existingSecret=sentinel-postgres
kubectl get pods -n sentinel-system
```

Open the deployed dashboard:

```powershell
kubectl -n sentinel-system port-forward svc/sentinel-sentinel-ai-dashboard 3001:3000
```

Then visit [http://localhost:3001](http://localhost:3001). Keep the port-forward terminal open while using the dashboard.

For a public cluster, build and push images to your registry, override the three image repositories/tags, and configure Ingress. Full instructions are in [the generic installation guide](docs/open-source-install.md).

## Live self-healing ride demo

The `demo` namespace contains a real ride-booking workload:

```text
ride-gateway -> driver-service
             -> pricing-service
             -> payment-service
```

Each request records real latency and success/failure telemetry. The dashboard begins empty; it fills only with live requests and heartbeats.

### 1. Enable live mode only for your demo namespace

```powershell
helm upgrade sentinel ./charts/sentinel-ai --namespace sentinel-system --reuse-values --set analyzer.executionMode=live --set analyzer.kubectlEnabled=true --set rbac.allowedNamespaces[0]=demo
```

### 2. Build and deploy the ride services

```powershell
corepack pnpm --filter @sentinel/ride-services build
docker build -f apps/ride-services/Dockerfile -t sentinel-ride-service:v3 .
kubectl create namespace demo --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f infra/k8s/ride-demo.yaml
kubectl rollout status deployment/ride-gateway -n demo --timeout=90s
```

### 3. Send paced traffic

```powershell
$env:RIDE_API_URL = 'http://localhost:30081'
$env:CONCURRENCY = '2'
$env:DURATION_SECONDS = '180'
$env:REQUEST_INTERVAL_MS = '350'
node scripts/ride-load-test.mjs
```

### 4. Trigger a controlled outage

While the traffic script is running, use a second terminal:

```powershell
kubectl scale deployment driver-service -n demo --replicas=0
kubectl get deployment driver-service -n demo -w
```

Expected result: Sentinel opens a fresh driver incident, selects the bounded `scale` action, restores the configured replica count, verifies the rollout and telemetry, marks the incident **resolved**, and creates a report. See the complete [ride-demo guide](docs/ride-demo.md).

## Integrate your own service

You can use Sentinel with any Kubernetes service.

1. Instrument it with OpenTelemetry and export traces, metrics, and logs to SigNoz, Grafana Alloy/Tempo/Prometheus, or another compatible backend.
2. Send alert webhooks to Sentinel's SigNoz endpoint, or post lightweight request outcomes to `/api/telemetry/ingest`.
3. Install a namespace-scoped `RemediationPolicy` that limits allowed actions and replica limits.
4. Start in **Approval required** mode; enable autonomous remediation only after you review the policy and RBAC.

Minimal request telemetry payload:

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

Read [how to integrate an application](docs/open-source-install.md) and the [observability guide](docs/observability-guide.md).

## Safety model

Sentinel is intentionally conservative:

- Simulation is the default.
- Live mode requires both `EXECUTION_MODE=live` and `KUBECTL_ENABLED=true`.
- Only `scale`, `restart`, and `rollback` actions are accepted.
- Namespace allowlists, action allowlists, replica bounds, and maintenance freeze are enforced.
- Kubernetes calls use argument arrays, never shell commands.
- Sentinel verifies Kubernetes rollout health and fresh telemetry before closure.
- Failed verification remains visible and can escalate through Slack/email configuration.

Do not grant cluster-admin. Use the chart's namespace-scoped Role and begin with a non-production namespace.

## Documentation

- [Architecture & 12-step Data Flow diagrams](docs/architecture-and-dataflow.md)
- [macOS Docker Desktop Kubernetes Self-Healing Setup & Test Guide](docs/macos-k8s-setup.md)
- [API Reference (Fastify Control Plane + FastAPI OpenAPI Analyzer)](docs/api-reference.md)
- [Performance & Diagnosis Evaluation Report](docs/performance-evaluation-report.md)
- [Final Hackathon Implementation Audit](FINAL_PROJECT_AUDIT.md)
- [Complete System Test, Security & Production Report](PROJECT_SENTINEL_COMPLETE_TEST_REPORT.md)
- [Local and production installation](docs/open-source-install.md)
- [Cloud deployment guide (EKS, GKE, AKS, Docker Compose, CI/CD)](docs/cloud-deployment.md)
- [Render free-tier Analyzer deployment](docs/render-free-deployment.md)
- [Hackathon submission readiness checklist](docs/hackathon-submission-readiness.md)
- [Generative AI diagnosis & evaluation](docs/genai-evaluation.md)
- [Observability, SigNoz, and Grafana-style workflow](docs/observability-guide.md)
- [Live ride-service demo and self-healing test](docs/ride-demo.md)
- [Safe recovery and escalation runbook](docs/self-healing-runbook.md)
- [Fault injection / rollback demo](docs/fault-injection-demo.md)
- [SigNoz runbook](docs/signoz-runbook.md)
- [Helm chart documentation](charts/sentinel-ai/README.md)

## Verify changes

```bash
corepack pnpm --filter @sentinel/api typecheck && corepack pnpm --filter @sentinel/api build && corepack pnpm --filter @sentinel/api test
corepack pnpm --filter @sentinel/dashboard typecheck && corepack pnpm --filter @sentinel/dashboard build
cd apps/analyzer && uv run python -m unittest discover -s tests && uv run python -m src.eval --mode deterministic --strict
# Cross-browser UI & RBAC E2E test suite (Chrome + WebKit):
./e2e/node_modules/.bin/playwright test --config=e2e/playwright.config.ts --workers=1
# Reproducible 12-step live stack verification (with API :4000 and Analyzer :8001 running):
node scripts/demo-e2e.mjs
```

## Contributing and security

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request and report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Adoption AI is available under the [MIT License](LICENSE).
