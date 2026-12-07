import { context, metrics, propagation, trace } from "@opentelemetry/api";

// Keep the lightweight prediction path free of exporter/instrumentation imports.
// Monitoring export is enabled only when a collector URL is explicitly set.
const configuredEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
let sdk: { shutdown(): Promise<void> } | undefined;

export const sentinelMeter = metrics.getMeter("sentinel-api", "0.1.0");
export const incidentsCreated = sentinelMeter.createCounter("sentinel.incidents.created", { description: "Incidents created by Sentinel" });
export const agentRuns = sentinelMeter.createCounter("sentinel.agent.runs", { description: "Agent workflow runs" });
export const remediationDuration = sentinelMeter.createHistogram("sentinel.remediation.duration", { unit: "ms", description: "End-to-end investigation time" });
export const tracer = trace.getTracer("sentinel-api", "0.1.0");

const HTTP_BUCKETS_SEC = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const MAX_HTTP_METRIC_SERIES = 512;
const httpRequestCounter = new Map<string, number>();
const httpErrorCounter = new Map<string, number>();
const httpDurationBuckets = new Map<string, { buckets: number[]; sumSec: number; count: number }>();

function esc(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("\n", "\\n");
}

export function recordApiHttpMetric(route: string, method: string, status: number, durationMs: number): void {
  const safeRoute = route.startsWith("/") && route.length <= 200 && !route.includes("?") ? route : "unmatched";
  const knownMethod = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"].includes(method)
    ? method
    : "OTHER";
  const key = `${safeRoute}|${knownMethod}|${status}`;
  if (httpRequestCounter.has(key) || httpRequestCounter.size < MAX_HTTP_METRIC_SERIES) {
    httpRequestCounter.set(key, (httpRequestCounter.get(key) ?? 0) + 1);
  }
  if (status >= 500) {
    if (httpErrorCounter.has(safeRoute) || httpErrorCounter.size < MAX_HTTP_METRIC_SERIES) {
      httpErrorCounter.set(safeRoute, (httpErrorCounter.get(safeRoute) ?? 0) + 1);
    }
  }
  let stat = httpDurationBuckets.get(safeRoute);
  if (!stat) {
    if (httpDurationBuckets.size >= MAX_HTTP_METRIC_SERIES) return;
    stat = { buckets: HTTP_BUCKETS_SEC.map(() => 0), sumSec: 0, count: 0 };
    httpDurationBuckets.set(safeRoute, stat);
  }
  const sec = Math.max(0, durationMs / 1000);
  stat.sumSec += sec;
  stat.count += 1;
  HTTP_BUCKETS_SEC.forEach((bound, idx) => {
    if (sec <= bound) stat.buckets[idx] += 1;
  });
}

export function renderApiPrometheusMetrics(snapshot: {
  incidentsByStatus: Record<string, number>;
  incidentsBySeverity: Record<string, number>;
  incidentsCreatedTotal: number;
  servicesTotal: number;
  servicesHealthy: number;
  servicesDegraded: number;
}): string {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  const cpuSec = Number(((cpu.user + cpu.system) / 1_000_000).toFixed(6));
  const lines: string[] = [
    "# HELP sentinel_api_up Whether the Sentinel Fastify API control plane is up.",
    "# TYPE sentinel_api_up gauge",
    "sentinel_api_up 1",
    "# HELP sentinel_api_process_resident_memory_bytes Resident memory size in bytes.",
    "# TYPE sentinel_api_process_resident_memory_bytes gauge",
    `sentinel_api_process_resident_memory_bytes ${mem.rss}`,
    "# HELP sentinel_api_process_cpu_seconds_total Total user and system CPU time spent in seconds.",
    "# TYPE sentinel_api_process_cpu_seconds_total counter",
    `sentinel_api_process_cpu_seconds_total ${cpuSec}`,
    "# HELP sentinel_api_process_uptime_seconds Uptime of Sentinel API in seconds.",
    "# TYPE sentinel_api_process_uptime_seconds gauge",
    `sentinel_api_process_uptime_seconds ${Number(process.uptime().toFixed(3))}`,
    "# HELP sentinel_incidents_created_total Cumulative incidents recorded in the active store.",
    "# TYPE sentinel_incidents_created_total gauge",
    `sentinel_incidents_created_total ${snapshot.incidentsCreatedTotal}`,
    "# HELP sentinel_services_monitored_total Number of monitored application services.",
    "# TYPE sentinel_services_monitored_total gauge",
    `sentinel_services_monitored_total ${snapshot.servicesTotal}`,
    "# HELP sentinel_services_healthy Number of currently healthy application services.",
    "# TYPE sentinel_services_healthy gauge",
    `sentinel_services_healthy ${snapshot.servicesHealthy}`,
    "# HELP sentinel_services_degraded Number of degraded/unhealthy application services.",
    "# TYPE sentinel_services_degraded gauge",
    `sentinel_services_degraded ${snapshot.servicesDegraded}`,
    "# HELP sentinel_incidents_by_status Current count of Sentinel incidents by lifecycle status.",
    "# TYPE sentinel_incidents_by_status gauge"
  ];
  for (const [status, count] of Object.entries(snapshot.incidentsByStatus)) {
    lines.push(`sentinel_incidents_by_status{status="${esc(status)}"} ${count}`);
  }
  lines.push("# HELP sentinel_incidents_by_severity Current count of active Sentinel incidents by severity.");
  lines.push("# TYPE sentinel_incidents_by_severity gauge");
  for (const [severity, count] of Object.entries(snapshot.incidentsBySeverity)) {
    lines.push(`sentinel_incidents_by_severity{severity="${esc(severity)}"} ${count}`);
  }
  lines.push("# HELP sentinel_http_requests_total Total HTTP requests served by Sentinel API.");
  lines.push("# TYPE sentinel_http_requests_total counter");
  for (const [key, count] of httpRequestCounter.entries()) {
    const [route, method, status] = key.split("|");
    lines.push(`sentinel_http_requests_total{route="${esc(route)}",method="${esc(method)}",status="${esc(status)}"} ${count}`);
  }
  lines.push("# HELP sentinel_http_errors_total Total 5xx responses returned by Sentinel API.");
  lines.push("# TYPE sentinel_http_errors_total counter");
  for (const [route, count] of httpErrorCounter.entries()) {
    lines.push(`sentinel_http_errors_total{route="${esc(route)}"} ${count}`);
  }
  lines.push("# HELP sentinel_http_request_duration_seconds Sentinel API HTTP latency histogram in seconds.");
  lines.push("# TYPE sentinel_http_request_duration_seconds histogram");
  for (const [route, stat] of httpDurationBuckets.entries()) {
    HTTP_BUCKETS_SEC.forEach((bound, idx) => {
      lines.push(`sentinel_http_request_duration_seconds_bucket{route="${esc(route)}",le="${bound}"} ${stat.buckets[idx]}`);
    });
    lines.push(
      `sentinel_http_request_duration_seconds_bucket{route="${esc(route)}",le="+Inf"} ${stat.count}`,
      `sentinel_http_request_duration_seconds_sum{route="${esc(route)}"} ${stat.sumSec.toFixed(6)}`,
      `sentinel_http_request_duration_seconds_count{route="${esc(route)}"} ${stat.count}`
    );
  }
  return `${lines.join("\n")}\n`;
}

export function activeTraceContextFields(): Record<string, string> {
  const span = trace.getSpan(context.active());
  if (!span) return {};
  const sc = span.spanContext();
  if (!sc.traceId || sc.traceId === "00000000000000000000000000000000") return {};
  return { traceId: sc.traceId, spanId: sc.spanId };
}

export function injectTraceHeaders(headers: Record<string, string>): Record<string, string> {
  propagation.inject(context.active(), headers);
  return headers;
}

export async function startTelemetry(): Promise<void> {
  if (!configuredEndpoint) return;
  try {
    const [metricsExporter, tracesExporter, instrumentations, resources, sdkMetrics, nodeSdk, conventions] = await Promise.all([
      import("@opentelemetry/exporter-metrics-otlp-proto"),
      import("@opentelemetry/exporter-trace-otlp-proto"),
      import("@opentelemetry/auto-instrumentations-node"),
      import("@opentelemetry/resources"),
      import("@opentelemetry/sdk-metrics"),
      import("@opentelemetry/sdk-node"),
      import("@opentelemetry/semantic-conventions")
    ]);
    const metricEndpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() || configuredEndpoint.replace(/traces$/, "metrics");
    const configuredSdk = new nodeSdk.NodeSDK({
      resource: resources.resourceFromAttributes({
        [conventions.ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? "sentinel-api",
        [conventions.ATTR_SERVICE_VERSION]: "0.1.0",
        "k8s.namespace.name": process.env.POD_NAMESPACE ?? "sentinel-system",
        "deployment.environment": process.env.NODE_ENV ?? "development"
      }),
      traceExporter: new tracesExporter.OTLPTraceExporter({ url: configuredEndpoint, timeoutMillis: 2000 }),
      metricReader: new sdkMetrics.PeriodicExportingMetricReader({
        exporter: new metricsExporter.OTLPMetricExporter({ url: metricEndpoint, timeoutMillis: 2000 }),
        exportIntervalMillis: 15_000
      }),
      instrumentations: [instrumentations.getNodeAutoInstrumentations()]
    });
    await configuredSdk.start();
    sdk = configuredSdk;
  } catch {
    // OpenTelemetry exporter failure must never block control-plane startup.
  }
}

export async function stopTelemetry(): Promise<void> {
  try {
    await sdk?.shutdown();
  } catch {
    // Best-effort shutdown.
  }
}

