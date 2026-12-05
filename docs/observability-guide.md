# Observability guide: use Sentinel with SigNoz and Grafana-style dashboards

Sentinel is an **SRE control plane**, not a telemetry database. Keep using SigNoz, Grafana, Prometheus, Loki, Tempo, or your preferred OpenTelemetry backend to collect, retain, query, and visualize telemetry. Sentinel adds an incident workflow and a tightly bounded Kubernetes remediation path on top of that data.

## What goes where?

| Need | SigNoz / Grafana-style backend | Sentinel AI |
|---|---|---|
| Store traces, logs, and metrics | Yes | No |
| Build arbitrary dashboards and long-term queries | Yes | Focused live operations view |
| Alert on a threshold | Yes | Receives alert webhook or live telemetry signal |
| Correlate service symptoms with Kubernetes state | Partial | Yes |
| Propose a remediation plan | No | Yes |
| Run a policy-checked action | No | Yes, only bounded actions |
| Verify a Kubernetes recovery | Manual | Automatic, with fresh telemetry |
| Save an incident report | Optional | Yes |

## Sentinel observability workspace

Open **Observability** in the Sentinel dashboard to use it as an operations view similar to a Grafana service overview:

1. Select the time window and inspect the service cards.
2. Compare request rate, error rate, p50/p95/p99 latency, and Apdex.
3. Review the key-operation table to find slow or error-prone routes.
4. Use timestamps and live signals to match an issue with the incident timeline.
5. Select **Explore traces in SigNoz** when you need the raw trace waterfall, logs, spans, or longer retention.

The data is intentionally split this way:

- **Request telemetry** contributes to request rate, latency percentiles, error rate, and Apdex.
- **Heartbeats** show that a Pod/service is reachable but do not falsely improve SLO charts.
- **Kubernetes evidence** shows deployment desired/ready replicas, rollout conditions, and Pod state.
- **SigNoz evidence** provides detailed traces, logs, metrics, and alert context.

## Instrument an application

### Option A: OpenTelemetry + SigNoz

Instrument services with the OpenTelemetry SDK for your language and export OTLP to SigNoz. Use stable resource attributes:

```text
service.name=checkout-service
service.namespace=payments
deployment.environment=staging
```

Create SigNoz alerts for latency, error rate, unavailable Pods, or dependency failures. Point an alert webhook at Sentinel:

```text
POST https://sentinel.example.com/api/alerts/signoz
```

Sentinel accepts the alert, creates an incident, adds its own workflow spans, and links the incident back to SigNoz for investigation.

### Option B: lightweight live request telemetry

For a focused real-time Sentinel SLO view, send a request result to the ingest endpoint after each request or sample it in a middleware layer:

```http
POST /api/telemetry/ingest
Content-Type: application/json

{
  "service": "checkout-service",
  "namespace": "payments",
  "latencyMs": 184,
  "success": true,
  "status": 200,
  "kind": "request"
}
```

For service reachability, send a heartbeat every 10 seconds:

```json
{
  "service": "checkout-service",
  "namespace": "payments",
  "latencyMs": 0,
  "success": true,
  "status": 200,
  "kind": "heartbeat"
}
```

Heartbeats are excluded from request rate, latency, Apdex, and error-rate calculations. They allow Sentinel to verify recovery after customer traffic stops.

## Example: Node.js middleware

This example is intentionally backend-agnostic. Add it around your route handlers after the response finishes:

```ts
async function sendSentinelTelemetry(input: {
  latencyMs: number;
  status: number;
}) {
  await fetch(process.env.SENTINEL_TELEMETRY_URL!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      service: process.env.OTEL_SERVICE_NAME ?? "checkout-service",
      namespace: process.env.POD_NAMESPACE ?? "default",
      latencyMs: input.latencyMs,
      success: input.status < 500,
      status: input.status,
      kind: "request"
    })
  });
}
```

For a Pod in the same cluster, set `SENTINEL_TELEMETRY_URL` to the internal API Service, for example:

```text
http://sentinel-sentinel-ai-api.sentinel-system.svc.cluster.local:4000/api/telemetry/ingest
```

Never use `localhost` from inside a Kubernetes Pod: it refers to that Pod, not Sentinel.

## Suggested SigNoz panels and alerts

Build these in SigNoz for long-term investigation, then use Sentinel for response and verification:

| Signal | Suggested alert | Sentinel response evidence |
|---|---|---|
| p95 latency | SLO breach for 5 minutes | Slow traces, recent request p95, dependency calls |
| 5xx error rate | Error rate above 5% | Failed requests, error spans, deployment health |
| Pod availability | Ready replicas below desired | Kubernetes rollout and Pod state |
| Dependency timeout | External/database span duration | Trace correlation and affected service |
| Missing traffic/heartbeat | No heartbeat for 25 seconds | Last-seen timestamp and Deployment replica count |

## Demo workflow with the ride services

1. Start the Sentinel dashboard and the ride demo as described in [ride-demo.md](ride-demo.md).
2. In Sentinel **Observability**, see `ride-gateway`, `driver-service`, `pricing-service`, and `payment-service`.
3. In SigNoz, open trace explorer and filter by the same `service.name`.
4. Start paced traffic.
5. Scale `driver-service` to zero replicas.
6. Watch the request failures and latency signal create an incident.
7. Sentinel scales the only affected Deployment back to the allowed replica count.
8. Watch the new Pods become ready and Sentinel resolve the incident only after healthy rollout and fresh telemetry.
9. Open **Reports** for the permanent recovery record.

## Operational advice

- Use Grafana/SigNoz for wide, historical exploration and team dashboards.
- Use Sentinel when an alert needs a safe, repeatable response path.
- Begin with **Approval required** mode, one non-production namespace, and one or two allowlisted Deployments.
- Keep an operator in the loop for database, data-integrity, security, or broad multi-service incidents.
- Treat a resolved Sentinel incident as verified service recovery, not automatically as a root-cause fix. Use the report to create preventive follow-up work.
