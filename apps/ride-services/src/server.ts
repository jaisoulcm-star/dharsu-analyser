import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

type Role = "ride-gateway" | "driver-service" | "pricing-service" | "payment-service";
type DependencyResult = { service: Role; ok: boolean; durationMs: number; status: number };
type SpanContext = { traceId: string; spanId: string; parentSpanId?: string };

const role = (process.env.SERVICE_NAME ?? "ride-gateway") as Role;
const port = Number(process.env.PORT ?? 8080);
const telemetryUrl = process.env.SENTINEL_TELEMETRY_URL ?? "";
const namespace = process.env.POD_NAMESPACE ?? "demo";
const podName = process.env.HOSTNAME ?? `${role}-local`;
const failMode = process.env.FAIL_MODE ?? "none";
const requestDelayMs = Number(process.env.REQUEST_DELAY_MS ?? "0");
const maxTelemetryInFlight = Number(process.env.SENTINEL_TELEMETRY_MAX_IN_FLIGHT ?? "32");
const otlpTraceEndpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim();
let telemetryInFlight = 0;
let otlpInFlight = 0;

const dependencies: Record<Exclude<Role, "ride-gateway">, string> = {
  "driver-service": process.env.DRIVER_SERVICE_URL ?? "http://driver-service:8080/drivers/nearby",
  "pricing-service": process.env.PRICING_SERVICE_URL ?? "http://pricing-service:8080/prices/estimate",
  "payment-service": process.env.PAYMENT_SERVICE_URL ?? "http://payment-service:8080/payments/authorize"
};

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const HISTOGRAM_BUCKETS_SEC = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const requestCounts = new Map<string, number>();
const errorCounts = new Map<string, number>();
const dependencyCounts = new Map<string, number>();
const durationStats = new Map<string, { buckets: number[]; sumSec: number; count: number }>();

function labelKey(parts: string[]): string {
  return parts.join("|");
}

function recordHttpMetric(route: string, method: string, status: number, durationMs: number): void {
  const reqKey = labelKey([route, method, String(status)]);
  requestCounts.set(reqKey, (requestCounts.get(reqKey) ?? 0) + 1);
  if (status >= 500) {
    errorCounts.set(route, (errorCounts.get(route) ?? 0) + 1);
  }
  let stat = durationStats.get(route);
  if (!stat) {
    stat = { buckets: HISTOGRAM_BUCKETS_SEC.map(() => 0), sumSec: 0, count: 0 };
    durationStats.set(route, stat);
  }
  const sec = Math.max(0, durationMs / 1000);
  stat.sumSec += sec;
  stat.count += 1;
  HISTOGRAM_BUCKETS_SEC.forEach((bound, idx) => {
    if (sec <= bound) stat.buckets[idx] += 1;
  });
}

function escapeProm(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("\n", "\\n");
}

function renderPrometheusMetrics(): string {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  const cpuSec = Number(((cpu.user + cpu.system) / 1_000_000).toFixed(6));
  const lines: string[] = [
    "# HELP service_up Whether this ride-demo service considers itself healthy (1=up, 0=failing).",
    "# TYPE service_up gauge",
    `service_up{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",fail_mode="${escapeProm(failMode)}"} ${failMode === "error" ? 0 : 1}`,
    "# HELP process_resident_memory_bytes Resident memory size in bytes.",
    "# TYPE process_resident_memory_bytes gauge",
    `process_resident_memory_bytes{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}"} ${mem.rss}`,
    "# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds.",
    "# TYPE process_cpu_seconds_total counter",
    `process_cpu_seconds_total{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}"} ${cpuSec}`,
    "# HELP process_uptime_seconds Process uptime in seconds.",
    "# TYPE process_uptime_seconds gauge",
    `process_uptime_seconds{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}"} ${Number(process.uptime().toFixed(3))}`,
    "# HELP http_requests_total Total HTTP requests handled by this service.",
    "# TYPE http_requests_total counter"
  ];
  for (const [key, count] of requestCounts.entries()) {
    const [route, method, status] = key.split("|");
    lines.push(
      `http_requests_total{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",route="${escapeProm(route)}",method="${escapeProm(method)}",status="${escapeProm(status)}"} ${count}`
    );
  }
  lines.push("# HELP http_request_errors_total Total HTTP 5xx error responses by route.");
  lines.push("# TYPE http_request_errors_total counter");
  for (const [route, count] of errorCounts.entries()) {
    lines.push(`http_request_errors_total{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",route="${escapeProm(route)}"} ${count}`);
  }
  lines.push("# HELP http_request_duration_seconds HTTP request duration histogram in seconds.");
  lines.push("# TYPE http_request_duration_seconds histogram");
  for (const [route, stat] of durationStats.entries()) {
    HISTOGRAM_BUCKETS_SEC.forEach((bound, idx) => {
      lines.push(
        `http_request_duration_seconds_bucket{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",route="${escapeProm(route)}",le="${bound}"} ${stat.buckets[idx]}`
      );
    });
    lines.push(
      `http_request_duration_seconds_bucket{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",route="${escapeProm(route)}",le="+Inf"} ${stat.count}`,
      `http_request_duration_seconds_sum{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",route="${escapeProm(route)}"} ${stat.sumSec.toFixed(6)}`,
      `http_request_duration_seconds_count{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",route="${escapeProm(route)}"} ${stat.count}`
    );
  }
  if (dependencyCounts.size > 0) {
    lines.push("# HELP ride_dependency_requests_total Downstream service requests executed by ride-gateway.");
    lines.push("# TYPE ride_dependency_requests_total counter");
    for (const [key, count] of dependencyCounts.entries()) {
      const [dependency, status] = key.split("|");
      lines.push(
        `ride_dependency_requests_total{service="${escapeProm(role)}",namespace="${escapeProm(namespace)}",dependency="${escapeProm(dependency)}",status="${escapeProm(status)}"} ${count}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function parseTraceContext(request: IncomingMessage): SpanContext {
  const header = request.headers.traceparent;
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw) {
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(raw.trim());
    if (match && match[1] !== "00000000000000000000000000000000") {
      return {
        traceId: match[1].toLowerCase(),
        parentSpanId: match[2].toLowerCase(),
        spanId: randomBytes(8).toString("hex")
      };
    }
  }
  return {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex")
  };
}

function formatTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

function emitLog(level: "info" | "warn" | "error", message: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: role,
    namespace,
    pod: podName,
    message,
    ...fields
  });
  if (level === "error") console.error(line);
  else console.log(line);
}

async function exportOtlpSpan(params: {
  ctx: SpanContext;
  name: string;
  kind: 2 | 3; // 2=SERVER, 3=CLIENT
  startMsEpoch: number;
  endMsEpoch: number;
  status: number;
  route: string;
  targetService?: string;
  errorMessage?: string;
}): Promise<void> {
  if (!otlpTraceEndpoint || otlpInFlight >= 24) return;
  otlpInFlight += 1;
  try {
    const startNs = `${Math.round(params.startMsEpoch)}000000`;
    const endNs = `${Math.max(Math.round(params.endMsEpoch), Math.round(params.startMsEpoch) + 1)}000000`;
    const span: Record<string, unknown> = {
      traceId: params.ctx.traceId,
      spanId: params.ctx.spanId,
      ...(params.ctx.parentSpanId ? { parentSpanId: params.ctx.parentSpanId } : {}),
      name: params.name,
      kind: params.kind,
      startTimeUnixNano: startNs,
      endTimeUnixNano: endNs,
      attributes: [
        { key: "http.route", value: { stringValue: params.route } },
        { key: "http.response.status_code", value: { intValue: params.status } },
        { key: "k8s.namespace.name", value: { stringValue: namespace } },
        ...(params.targetService ? [{ key: "peer.service", value: { stringValue: params.targetService } }] : []),
        ...(params.errorMessage ? [{ key: "error.message", value: { stringValue: params.errorMessage } }] : [])
      ],
      status: params.status >= 500
        ? { code: 2, message: params.errorMessage ?? `HTTP ${params.status}` }
        : { code: 1 }
    };
    await fetch(otlpTraceEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: role } },
                { key: "k8s.namespace.name", value: { stringValue: namespace } },
                { key: "k8s.pod.name", value: { stringValue: podName } }
              ]
            },
            scopeSpans: [
              {
                scope: { name: "sentinel-ride-services", version: "0.2.0" },
                spans: [span]
              }
            ]
          }
        ]
      }),
      signal: AbortSignal.timeout(500)
    });
  } catch {
    // OpenTelemetry export must never fail ride requests or probes when collector is offline.
  } finally {
    otlpInFlight -= 1;
  }
}

function json(response: ServerResponse, status: number, payload: object, traceId?: string): void {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (traceId) headers["x-trace-id"] = traceId;
  response.writeHead(status, headers);
  response.end(JSON.stringify(payload));
}

async function reportTelemetry(service: Role, durationMs: number, success: boolean, status: number, kind: "request" | "heartbeat" = "request"): Promise<void> {
  // Telemetry is best-effort. Under a deliberate load test, never allow
  // observability requests to exhaust the gateway event loop or prevent its
  // health probes from responding.
  if (!telemetryUrl || telemetryInFlight >= maxTelemetryInFlight) return;
  telemetryInFlight += 1;
  try {
    await fetch(telemetryUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service, namespace, latencyMs: Math.round(durationMs), success, status, kind, source: "ride-demo" }),
      signal: AbortSignal.timeout(800)
    });
  } catch {
    // Sentinel observability must never make the ride request fail.
  } finally {
    telemetryInFlight -= 1;
  }
}

async function callDependency(service: Exclude<Role, "ride-gateway">, parentCtx: SpanContext): Promise<DependencyResult> {
  const started = performance.now();
  const startedEpoch = Date.now();
  const childSpanId = randomBytes(8).toString("hex");
  const childCtx: SpanContext = { traceId: parentCtx.traceId, spanId: childSpanId, parentSpanId: parentCtx.spanId };
  let ok = false;
  let status = 503;
  let errMsg: string | undefined;
  try {
    const response = await fetch(dependencies[service], {
      headers: { traceparent: formatTraceparent(parentCtx.traceId, childSpanId) },
      signal: AbortSignal.timeout(2_500)
    });
    ok = response.ok;
    status = response.status;
  } catch (err) {
    ok = false;
    status = 503;
    errMsg = err instanceof Error ? err.message : "Dependency timeout/error";
  }
  const durationMs = performance.now() - started;
  dependencyCounts.set(labelKey([service, String(status)]), (dependencyCounts.get(labelKey([service, String(status)])) ?? 0) + 1);
  void reportTelemetry(service, durationMs, ok, status);
  void exportOtlpSpan({
    ctx: childCtx,
    name: `HTTP GET ${service}`,
    kind: 3,
    startMsEpoch: startedEpoch,
    endMsEpoch: startedEpoch + durationMs,
    status,
    route: new URL(dependencies[service]).pathname,
    targetService: service,
    errorMessage: errMsg
  });
  return { service, ok, durationMs, status };
}

async function handleGateway(request: IncomingMessage, response: ServerResponse, ctx: SpanContext): Promise<void> {
  const started = performance.now();
  const startedEpoch = Date.now();
  const urlPath = (request.url ?? "/").split("?")[0];

  if (urlPath === "/metrics") {
    response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
    response.end(renderPrometheusMetrics());
    return;
  }
  if (urlPath.startsWith("/health")) {
    json(response, 200, { service: role, status: "ok" }, ctx.traceId);
    recordHttpMetric("/health", request.method ?? "GET", 200, performance.now() - started);
    return;
  }
  if (!urlPath.startsWith("/rides")) {
    json(response, 404, { error: "Route not found" }, ctx.traceId);
    recordHttpMetric("not_found", request.method ?? "GET", 404, performance.now() - started);
    return;
  }

  const results = await Promise.all([
    callDependency("driver-service", ctx),
    callDependency("pricing-service", ctx),
    callDependency("payment-service", ctx)
  ]);
  const success = results.every((result) => result.ok);
  const durationMs = performance.now() - started;
  const status = success ? 201 : 503;
  recordHttpMetric("/rides", request.method ?? "POST", status, durationMs);

  // Dependency calls are emitted individually above. Do not open a second
  // remediation incident for the gateway when it is only surfacing a
  // downstream outage; the failing dependency is the repair target.
  if (success) void reportTelemetry(role, durationMs, true, 201);
  emitLog(success ? "info" : "error", success ? "ride_request_completed" : "ride_request_failed", {
    method: request.method ?? "POST",
    path: urlPath,
    status,
    durationMs: Math.round(durationMs),
    traceId: ctx.traceId,
    spanId: ctx.spanId
  });
  void exportOtlpSpan({
    ctx,
    name: `${request.method ?? "POST"} /rides`,
    kind: 2,
    startMsEpoch: startedEpoch,
    endMsEpoch: startedEpoch + durationMs,
    status,
    route: "/rides",
    errorMessage: success ? undefined : "Downstream dependency failed"
  });

  if (!success) {
    json(response, 503, { error: "Ride request could not be completed", traceId: ctx.traceId, dependencies: results }, ctx.traceId);
    return;
  }
  json(response, 201, {
    rideId: `ride-${Math.random().toString(36).slice(2, 10)}`,
    status: "driver_assigned",
    traceId: ctx.traceId,
    durationMs: Math.round(durationMs),
    dependencies: results
  }, ctx.traceId);
}

async function handleDependency(request: IncomingMessage, response: ServerResponse, ctx: SpanContext): Promise<void> {
  const started = performance.now();
  const startedEpoch = Date.now();
  const urlPath = (request.url ?? "/").split("?")[0];

  if (urlPath === "/metrics") {
    response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
    response.end(renderPrometheusMetrics());
    return;
  }
  if (urlPath.startsWith("/health")) {
    const status = failMode === "error" ? 503 : 200;
    json(response, status, { service: role, status: failMode === "error" ? "failing" : "ok" }, ctx.traceId);
    recordHttpMetric("/health", request.method ?? "GET", status, performance.now() - started);
    return;
  }
  if (failMode === "slow") await sleep(1_500);
  if (requestDelayMs > 0) await sleep(requestDelayMs);
  const durationMs = performance.now() - started;
  const route = urlPath || "/";
  if (failMode === "error") {
    recordHttpMetric(route, request.method ?? "GET", 503, durationMs);
    void reportTelemetry(role, durationMs, false, 503);
    emitLog("error", "dependency_request_failed", {
      method: request.method ?? "GET",
      path: urlPath,
      status: 503,
      durationMs: Math.round(durationMs),
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      failMode
    });
    void exportOtlpSpan({
      ctx,
      name: `${request.method ?? "GET"} ${route}`,
      kind: 2,
      startMsEpoch: startedEpoch,
      endMsEpoch: startedEpoch + durationMs,
      status: 503,
      route,
      errorMessage: "Intentional dependency fault"
    });
    json(response, 503, { service: role, error: "Intentional dependency fault", traceId: ctx.traceId }, ctx.traceId);
    return;
  }
  recordHttpMetric(route, request.method ?? "GET", 200, durationMs);
  void reportTelemetry(role, durationMs, true, 200);
  emitLog("info", "dependency_request_completed", {
    method: request.method ?? "GET",
    path: urlPath,
    status: 200,
    durationMs: Math.round(durationMs),
    traceId: ctx.traceId,
    spanId: ctx.spanId
  });
  void exportOtlpSpan({
    ctx,
    name: `${request.method ?? "GET"} ${route}`,
    kind: 2,
    startMsEpoch: startedEpoch,
    endMsEpoch: startedEpoch + durationMs,
    status: 200,
    route
  });
  json(response, 200, { service: role, status: "ok", traceId: ctx.traceId, durationMs: Math.round(durationMs) }, ctx.traceId);
}

const server = createServer((request, response) => {
  const ctx = parseTraceContext(request);
  void (role === "ride-gateway" ? handleGateway(request, response, ctx) : handleDependency(request, response, ctx));
});

server.listen(port, "0.0.0.0", () => {
  emitLog("info", "service_started", {
    port,
    failMode,
    telemetryEnabled: Boolean(telemetryUrl),
    otlpTracingEnabled: Boolean(otlpTraceEndpoint)
  });
  // A lightweight heartbeat keeps Observability populated between user requests.
  // Request p95/error metrics remain request-only in the API store.
  void reportTelemetry(role, 0, true, 200, "heartbeat");
});

setInterval(() => void reportTelemetry(role, 0, true, 200, "heartbeat"), Number(process.env.SENTINEL_HEARTBEAT_MS ?? 10_000)).unref();
