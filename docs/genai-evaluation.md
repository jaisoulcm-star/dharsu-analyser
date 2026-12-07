# Optional diagnosis and evaluation

The low-memory prediction workflow does not need a language model. The optional
FastAPI analyzer adds evidence-based root cause diagnosis, bounded recovery
planning, and fixture evaluation. It can use deterministic diagnosis without a
provider or connect to a remote GenAI provider when one is configured. No model
is downloaded to the computer.

## Run deterministic evaluation

From `apps/analyzer`:

```sh
uv sync
uv run python -m src.eval --list
uv run python -m src.eval --mode deterministic --strict
```

This replays saved fixtures and checks diagnosis and safety rules. It does not
call a model or a Kubernetes cluster.

## Optional live Gemini comparison

First revoke any provider key that was previously shared in chat and create a
replacement. Store the replacement only in the ignored `apps/analyzer/.env`
file or a secret manager. Do not paste credentials into chat, command history,
or tracked files.

Configure the local analyzer environment:

```env
LLM_PROVIDER=gemini
GEMINI_API_KEY=<store the fresh key locally>
SENTINEL_API_URL=http://localhost:4000
EXECUTION_MODE=simulate
KUBECTL_ENABLED=false
```

Leave `GEMINI_MODEL` blank to use the analyzer default, or set it to a model
available to your provider account. Provider availability, quotas, and prices
can change; check them before running a live evaluation. A live request can use
provider quota or cost money.

Then run the analyzer and select **AI Evals** in the dashboard, or run:

```sh
uv run python -m src.eval --mode compare --cases k8s-zero-replicas
```

The saved report should identify whether the GenAI path was configured and
which model answered. Do not describe deterministic fallback results as live
GenAI output. Use `/llm/status` to check configuration; it reports whether a
key is present without returning the key.

## Limits of the saved evidence

The committed reports under `docs/evidence/` are historical, deterministic or
pattern-scored fixture runs. They are not live GenAI evaluations, independent
model-judge reviews, or live Kubernetes recoveries. Capture a fresh report for
any claim about a live provider or cluster.
