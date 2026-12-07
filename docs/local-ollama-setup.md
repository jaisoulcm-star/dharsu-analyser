# Optional local Ollama analyzer

Ollama is an optional advanced integration. It is not used by the lightweight
prediction run described in the [README](../README.md). The predictor runs in
the Fastify API with ordinary CPU and does not need a model server.

If you specifically need the separate analyzer's Ollama integration, install
Ollama and a model supported by the analyzer, then configure the ignored local
`apps/analyzer/.env` file. Keep secrets out of source control. Start the
analyzer from `apps/analyzer` with:

```sh
uv sync
uv run uvicorn src.main:app --host 127.0.0.1 --port 8001
```

The cloud service cannot reach an Ollama server running on this computer. This
integration adds memory and startup cost; leave it disabled for the simple
prediction demo.
