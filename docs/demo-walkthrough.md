# Sentinel demo walkthrough

Sentinel has a low-memory prediction demo and a complete incident-response
demo. Both run on a computer with ordinary CPU. The first needs only the API
and dashboard. The second adds the optional FastAPI analyzer and can call a
remote Generative AI provider; it does not download a model or require a GPU.

## 1. Start the lightweight prediction demo

From the repository root:

```sh
corepack pnpm install
[ -f .env ] || cp .env.example .env
corepack pnpm dev
```

Open [http://localhost:3000](http://localhost:3000). The default scenario is
**ML prediction: rising latency**. Start it for `driver-service` in the `demo`
namespace.

The simulator emits successful requests whose latency rises gradually. The
dashboard should show a warning before the default 2,500 ms limit is reached,
including the current value, recent baseline, trend, and estimated time to the
limit. This small software-based predictor uses a rolling median/MAD baseline
and linear regression; the synthetic scenario demonstrates behavior, not
accuracy on a real workload.

## 2. Configure the optional AI analyzer

For the full problem-statement demo, use a **fresh** provider key in the ignored
local file `apps/analyzer/.env`. Do not paste keys into chat or commit them.
Since a key was previously shared in chat, revoke it and create a replacement
before using a remote model.

Set these values in `apps/analyzer/.env`:

```env
LLM_PROVIDER=gemini
GEMINI_API_KEY=<fresh key stored locally>
SENTINEL_API_URL=http://localhost:4000
EXECUTION_MODE=simulate
KUBECTL_ENABLED=false
```

If that file already exists, keep it and edit only the named settings. Never
copy a real key into a tracked example file.

Leave `LLM_MODEL` blank to use the analyzer's configured default. Remote
inference keeps model memory off this computer. If no provider is configured,
the analyzer uses its deterministic evidence-based diagnosis and labels the
result accordingly.

Start the analyzer in a separate terminal:

```sh
cd apps/analyzer
uv sync
uv run uvicorn src.main:app --host 127.0.0.1 --port 8001
```

The root `.env` should retain `ANALYZER_URL=http://localhost:8001`,
`EXECUTION_MODE=simulate`, and `KUBECTL_ENABLED=false`. If the analyzer API key
is enabled, put the same local-only `SENTINEL_ANALYZER_API_KEY` value in both
ignored `.env` files.

## 3. Demonstrate diagnosis and safe recovery

With all three processes running, return to the dashboard and choose **High CPU
utilization**. Sentinel detects the simulated resource spike, investigates
telemetry and logs, produces a diagnosis and bounded recovery plan, applies the
plan to the simulator, then checks fresh healthy telemetry. Review the incident
timeline, approval/safety result, verification, and report. No Kubernetes
cluster or real workload is changed.

When a fresh GenAI key is configured, the diagnosis should identify the live
provider and model. Without one, it uses the deterministic fallback; do not
describe fallback output as GenAI output. Run the [evaluation guide](genai-evaluation.md)
to compare the AI and deterministic paths on the recorded fixture cases.

## 4. Limits and cleanup

The API uses in-memory storage by default, bounds telemetry samples and tracked
services, and clears demo history when it restarts. Stop the simulation from
the dashboard when finished. The Render Analyzer is a separate cloud
component; see [Render deployment](render-free-deployment.md) for its current
state and setup.
