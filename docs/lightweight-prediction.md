# Lightweight software-based prediction

Sentinel's prediction path runs in the Fastify API on ordinary CPU. It uses
application telemetry only; it does not need hardware sensors, a GPU, a
downloaded model, or a hosted AI key.

## What it predicts

It watches p95 latency, error rate, CPU, memory, and database error rate. For
each metric, Sentinel compares the current value with a recent median/MAD
baseline and estimates a linear trend from recent samples. It reports an
anomaly or estimates how many minutes remain before the configured limit is
reached. The dashboard shows the metric, current value, and evidence behind the
warning.

This is a small statistical prediction model, not a deep neural network. It
uses no ML framework or model weights. Prediction details and tuning options
are in `apps/api/src/store.ts` and `apps/analyzer/src/anomaly.py`.

## Low-memory defaults

- The prediction-only local run uses the Next.js dashboard and Fastify API.
- PostgreSQL and Redis are optional; the API uses in-memory fallback without
  them.
- LLM inference is disabled by default. Ollama and hosted model APIs are
  optional advanced features.
- The API keeps telemetry within a 15-second live window and a 30-minute
  history window, with per-service caps of 1,500 and 1,200 samples by default
  and a default maximum of 32 tracked services. Limits can be lowered or raised
  in `.env` within hard upper bounds.
- Incidents, reports, knowledge entries, probe targets, and active simulations
  also have fixed limits so long-running demos do not grow without bound.
- Recovery stays in simulation unless an operator configures an authorized
  environment.

Run the prediction-only mode with `corepack pnpm dev`; no Docker services,
Python analyzer, Kubernetes cluster, or model server is needed. See the
[README quick start](../README.md#run-locally).
