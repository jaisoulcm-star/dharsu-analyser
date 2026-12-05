# OpenTelemetry routing

Sentinel exports API and FastAPI traces, metrics, and structured logs using OTLP.
When SigNoz is installed with Foundry, its ingester publishes OTLP on `4317` (gRPC)
and `4318` (HTTP). For local development use the HTTP endpoints shown in `.env.example`.

The `service.name` attributes are `sentinel-api` and `sentinel-analyzer`. The API adds
`sentinel.incident.id`, `sentinel.incident.severity`, `sentinel.agent.stage`, and
`sentinel.remediation.action` to relevant spans, making investigations filterable in
SigNoz Trace Explorer.
