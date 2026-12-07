# Local Ollama setup

Sentinel can run its analyzer with a local Ollama model. This avoids sending
diagnostic data to a hosted model API and does not need an API key. Ollama and
the model run on the same computer as the analyzer; the Render service cannot
reach this local model.

## Installed on this Mac

- Ollama is installed with Homebrew and runs as a local background service.
- Model: `qwen2.5:3b`.
- Local model API: `http://127.0.0.1:11434`.
- The analyzer configuration is in the ignored local file
  `apps/analyzer/.env` and is not committed.

To start Ollama after a restart:

```sh
brew services start ollama
```

To stop its background service:

```sh
brew services stop ollama
```

## Run Sentinel's analyzer locally

From the repository root:

```sh
cd apps/analyzer
uv sync
uv run uvicorn src.main:app --host 127.0.0.1 --port 8001
```

The API binds to the local computer only. Keep `EXECUTION_MODE=simulate` and
`KUBECTL_ENABLED=false` for this demo. The repository's local API defaults to
`http://localhost:8001` when `ANALYZER_URL` is not set.

To use it from Sentinel's local dashboard, open another terminal at the
repository root and run:

```sh
corepack pnpm dev
```

Use the local dashboard at `http://localhost:3000`. A dashboard hosted on
Render cannot access this Mac's local analyzer or Ollama service.

The free Render deployment remains in deterministic fallback mode. It cannot
use Ollama on this Mac unless a separately hosted Ollama server is provided.
