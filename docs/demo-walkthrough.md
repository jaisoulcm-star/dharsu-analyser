# Sentinel demo walkthrough

This is a reproducible, no-key demo using a recorded incident fixture and the
local Ollama model. Recovery runs in simulation; it does not change a live
Kubernetes cluster. Use it when a cluster is unavailable or for a safe first
demo. The full 13-case comparison is saved under
[`docs/evidence/local-ollama`](evidence/local-ollama/). The Render service's
safe deterministic one-case response is saved under
[`docs/evidence/render-deterministic`](evidence/render-deterministic/).

## Start the local stack

1. Follow [Local Ollama setup](local-ollama-setup.md). Ollama should be running
   with `qwen2.5:3b`.
2. In Terminal 1, start the analyzer:

   ```sh
   cd apps/analyzer
   uv run python -m uvicorn src.main:app --host 127.0.0.1 --port 8001
   ```

3. In Terminal 2, start the API and dashboard:

   ```sh
   corepack pnpm dev
   ```

4. Open `http://localhost:3000` and show service health, incidents, and the
   evaluation view.

## Run the zero-replica incident

In Terminal 3 from the repository root, run:

```sh
cd apps/analyzer
uv run python -m src.eval --mode compare --cases k8s-zero-replicas --out ../../docs/evidence/local-ollama
```

This fixture provides zero desired/available replicas, elevated latency, a high
error rate, and a Kubernetes scale-down event. The workflow replays monitoring,
anomaly detection, evidence-backed diagnosis, bounded `scale` planning, the
safety gate, simulated execution, recovery verification, and incident
recording. The comparison scores the deterministic and GenAI paths against the
same expected facts and safety rules. It does not claim a live pod recovered.

After the command completes, open the newly written Markdown report in
`docs/evidence/local-ollama/`. Explain that the scoring is pattern-based and
the scenario uses simulated recovery; do not present it as live-cluster MTTR.

## Live-cluster variant

For an actual controlled Kubernetes recovery, use
[`macos-k8s-setup.md`](macos-k8s-setup.md) and rehearse only in a disposable,
authorized cluster. The current Docker Desktop Kubernetes context was
unavailable during readiness review, so this variant has not been rehearsed.
