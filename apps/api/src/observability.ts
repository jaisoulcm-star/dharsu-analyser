import { z } from "zod";
import type { PrometheusAlertRecord } from "./types.js";

const SAFE_LABEL_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_TRACE_ID_RE = /^[a-fA-F0-9]{16,32}$/;

export const prometheusQuerySchema = z.object({
  query: z.string().trim().min(1).max(512),
  mode: z.enum(["instant", "range"]).default("instant"),
  windowMinutes: z.number().int().min(1).max(360).default(15),
  step: z.string().regex(/^[0-9]+(s|m|h)$/).default("15s")
});

export const lokiQuerySchema = z.object({
  namespace: z.string().trim().max(64).optional(),
  service: z.string().trim().max(64).optional(),
  pod: z.string().trim().max(128).optional(),
  severity: z.enum(["all", "info", "warn", "error", "debug"]).default("all"),
  search: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  lookbackMinutes: z.coerce.number().int().min(1).max(1440).default(30)
});

export const tempoSearchSchema = z.object({
  service: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  lookbackMinutes: z.coerce.number().int().min(1).max(1440).default(30)
});

export interface BackendEndpointConfig {
  prometheusUrl: string;
  alertmanagerUrl: string;
  lokiUrl: string;
  tempoUrl: string;
  grafanaInternalUrl: string;
  grafanaPublicUrl: string;
  otelHealthUrl: string;
  otlpEndpoint: string;
}

function inClusterDefault(envName: string, clusterDefault: string): string {
  const configured = process.env[envName]?.trim();
  if (configured === "disabled") return "";
  if (configured) return configured.replace(/\/+$/, "");
  if (process.env.KUBERNETES_SERVICE_HOST) return clusterDefault;
  return "";
}

export function resolveObservabilityConfig(): BackendEndpointConfig {
  const ns = process.env.MONITORING_NAMESPACE?.trim() || "monitoring";
  return {
    prometheusUrl: inClusterDefault("PROMETHEUS_URL", `http://prometheus.${ns}.svc.cluster.local:9090`),
    alertmanagerUrl: inClusterDefault("ALERTMANAGER_URL", `http://alertmanager.${ns}.svc.cluster.local:9093`),
    lokiUrl: inClusterDefault("LOKI_URL", `http://loki.${ns}.svc.cluster.local:3100`),
    tempoUrl: inClusterDefault("TEMPO_URL", `http://tempo.${ns}.svc.cluster.local:3200`),
    grafanaInternalUrl: inClusterDefault("GRAFANA_URL", `http://grafana.${ns}.svc.cluster.local:3000`),
    grafanaPublicUrl: (process.env.GRAFANA_PUBLIC_URL?.trim() || "http://localhost:30300").replace(/\/+$/, ""),
    otelHealthUrl: inClusterDefault("OTEL_COLLECTOR_HEALTH_URL", `http://otel-collector.${ns}.svc.cluster.local:13133`),
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || ""
  };
}

function safeLabel(input?: string): string {
  if (!input) return "";
  const trimmed = input.trim();
  return SAFE_LABEL_RE.test(trimmed) ? trimmed : "";
}

function escapeLogqlLiteral(input: string): string {
  return input.replace(/[\r\n]+/g, " ").replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
}

function redactSensitiveText(text: string): string {
  return text
    .replace(/(bearer\s+)[a-zA-Z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/(api[_-]?key|password|token|secret)(\s*[:=]\s*)([^\s,"']+)/gi, "$1$2[REDACTED]");
}

async function fetchJsonSafe(url: string, timeoutMs = 2_500): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      return { ok: false, status: response.status, data: parsed, error: `HTTP ${response.status}` };
    }
    return { ok: true, status: response.status, data: parsed };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err instanceof Error ? err.message : "Request failed" };
  }
}

async function probeComponent(name: string, url: string, healthPath: string, timeoutMs = 2_000) {
  if (!url) {
    return { name, configured: false, available: false, status: "unavailable" as const, url: null, detail: `${name} URL not configured` };
  }
  const res = await fetchJsonSafe(`${url}${healthPath}`, timeoutMs);
  return {
    name,
    configured: true,
    available: res.ok,
    status: res.ok ? ("healthy" as const) : ("unavailable" as const),
    url,
    detail: res.ok ? "Reachable" : (res.error ?? `HTTP ${res.status}`)
  };
}

export async function getObservabilityStatus(recordedAlerts: PrometheusAlertRecord[]) {
  const cfg = resolveObservabilityConfig();
  const [prometheus, alertmanager, loki, tempo, grafana, otelCollector, targetsRes] = await Promise.all([
    probeComponent("Prometheus", cfg.prometheusUrl, "/-/healthy"),
    probeComponent("Alertmanager", cfg.alertmanagerUrl, "/-/healthy"),
    probeComponent("Loki", cfg.lokiUrl, "/ready"),
    probeComponent("Tempo", cfg.tempoUrl, "/ready"),
    probeComponent("Grafana", cfg.grafanaInternalUrl, "/api/health"),
    probeComponent("OTel Collector", cfg.otelHealthUrl, "/"),
    cfg.prometheusUrl ? fetchJsonSafe(`${cfg.prometheusUrl}/api/v1/targets?state=active`, 2_500) : Promise.resolve({ ok: false, status: 0, data: null })
  ]);

  const activeTargets = (((targetsRes.data as { data?: { activeTargets?: Array<{ health?: string; scrapePool?: string; labels?: Record<string, string> }> } } | null)?.data?.activeTargets) ?? []);
  const upTargets = activeTargets.filter((t) => t.health === "up").length;
  const downTargets = activeTargets.filter((t) => t.health !== "up").length;

  return {
    checkedAt: new Date().toISOString(),
    grafanaPublicUrl: cfg.grafanaPublicUrl,
    otlpEndpoint: cfg.otlpEndpoint || null,
    components: { prometheus, alertmanager, loki, tempo, grafana, otelCollector },
    prometheusTargets: {
      available: targetsRes.ok,
      total: activeTargets.length,
      up: upTargets,
      down: downTargets,
      targets: activeTargets.slice(0, 30).map((t) => ({
        job: t.labels?.job ?? t.scrapePool ?? "unknown",
        instance: t.labels?.instance ?? "",
        namespace: t.labels?.kubernetes_namespace ?? t.labels?.namespace ?? "",
        health: t.health ?? "unknown"
      }))
    },
    recentAlerts: recordedAlerts.slice(0, 20)
  };
}

type PromVectorSample = { metric: Record<string, string>; value: [number, string] };

async function runPromInstant(prometheusUrl: string, query: string): Promise<{ ok: boolean; result: PromVectorSample[]; error?: string }> {
  if (!prometheusUrl) return { ok: false, result: [], error: "PROMETHEUS_URL not configured" };
  const res = await fetchJsonSafe(`${prometheusUrl}/api/v1/query?query=${encodeURIComponent(query)}`, 3_000);
  if (!res.ok) return { ok: false, result: [], error: res.error };
  const body = res.data as { status?: string; data?: { result?: PromVectorSample[] }; error?: string } | null;
  if (body?.status !== "success") {
    return { ok: false, result: [], error: body?.error ?? "PromQL error" };
  }
  return { ok: true, result: body.data?.result ?? [] };
}

function numVal(samples: PromVectorSample[], fallback = 0): number {
  const raw = samples[0]?.value?.[1];
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export async function queryPrometheus(params: z.infer<typeof prometheusQuerySchema>) {
  const cfg = resolveObservabilityConfig();
  if (!cfg.prometheusUrl) {
    return { available: false, error: "Prometheus is not configured (PROMETHEUS_URL unset)", resultType: null, result: [] };
  }
  if (/[\r\n]/.test(params.query)) {
    return { available: true, error: "Multiline PromQL is rejected", resultType: null, result: [] };
  }
  if (params.mode === "instant") {
    const res = await runPromInstant(cfg.prometheusUrl, params.query);
    return {
      available: res.ok,
      error: res.error ?? null,
      resultType: res.ok ? "vector" : null,
      result: res.result.map((s) => ({
        metric: s.metric,
        value: Number(s.value[1]),
        timestamp: new Date(s.value[0] * 1000).toISOString()
      }))
    };
  }
  const end = Math.floor(Date.now() / 1000);
  const start = end - params.windowMinutes * 60;
  const res = await fetchJsonSafe(
    `${cfg.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent(params.query)}&start=${start}&end=${end}&step=${encodeURIComponent(params.step)}`,
    3_500
  );
  if (!res.ok) return { available: false, error: res.error ?? "Prometheus unreachable", resultType: null, result: [] };
  const body = res.data as { status?: string; data?: { resultType?: string; result?: Array<{ metric: Record<string, string>; values: Array<[number, string]> }> }; error?: string } | null;
  if (body?.status !== "success") {
    return { available: true, error: body?.error ?? "PromQL range query failed", resultType: null, result: [] };
  }
  return {
    available: true,
    error: null,
    resultType: body.data?.resultType ?? "matrix",
    result: (body.data?.result ?? []).slice(0, 25).map((series) => ({
      metric: series.metric,
      values: (series.values ?? []).map(([ts, v]) => ({ timestamp: new Date(ts * 1000).toISOString(), value: Number(v) }))
    }))
  };
}

export async function getObservabilityMetrics() {
  const cfg = resolveObservabilityConfig();
  if (!cfg.prometheusUrl) {
    return {
      available: false,
      collectedAt: new Date().toISOString(),
      error: "PROMETHEUS_URL not configured",
      infrastructure: null,
      kubernetes: [],
      applications: [],
      firingAlerts: []
    };
  }

  const [
    cpuCoresRes,
    allocCpuRes,
    memBytesRes,
    machineMemRes,
    fsUsageRes,
    netRxRes,
    netTxRes,
    podCpuRes,
    podMemRes,
    podRestartsRes,
    appRpsRes,
    appErrRes,
    appP95Res,
    serviceUpRes,
    alertsRes
  ] = await Promise.all([
    runPromInstant(cfg.prometheusUrl, 'sum(rate(node_cpu_usage_seconds_total[2m])) or sum(rate(container_cpu_usage_seconds_total{container!="",pod!=""}[2m]))'),
    runPromInstant(cfg.prometheusUrl, 'sum(kube_node_status_allocatable{resource="cpu"})'),
    runPromInstant(cfg.prometheusUrl, 'sum(node_memory_working_set_bytes) or sum(container_memory_working_set_bytes{container!="",pod!=""})'),
    runPromInstant(cfg.prometheusUrl, 'sum(kube_node_status_allocatable{resource="memory"}) or sum(machine_memory_bytes)'),
    runPromInstant(cfg.prometheusUrl, 'max(container_fs_usage_bytes{id="/",device=~"/dev/.*"}) / (1024 * 1024 * 1024) or sum(container_fs_usage_bytes{container!=""}) / (1024 * 1024 * 1024)'),
    runPromInstant(cfg.prometheusUrl, 'sum(rate(container_network_receive_bytes_total{id="/",interface!~"lo|veth.*"}[2m])) / 1024 or sum(rate(container_network_receive_bytes_total{pod!=""}[2m])) / 1024'),
    runPromInstant(cfg.prometheusUrl, 'sum(rate(container_network_transmit_bytes_total{id="/",interface!~"lo|veth.*"}[2m])) / 1024 or sum(rate(container_network_transmit_bytes_total{pod!=""}[2m])) / 1024'),
    runPromInstant(cfg.prometheusUrl, 'topk(25, sum by (namespace, pod) (rate(pod_cpu_usage_seconds_total[2m]))) or topk(25, sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!="",pod!=""}[2m])))'),
    runPromInstant(cfg.prometheusUrl, 'topk(25, sum by (namespace, pod) (pod_memory_working_set_bytes) / (1024 * 1024)) or topk(25, sum by (namespace, pod) (container_memory_working_set_bytes{container!="",pod!=""}) / (1024 * 1024))'),
    runPromInstant(cfg.prometheusUrl, 'sum by (namespace, pod) (kube_pod_container_status_restarts_total)'),
    runPromInstant(cfg.prometheusUrl, 'sum by (service, namespace) (rate(http_requests_total{route!="/health"}[2m]))'),
    runPromInstant(cfg.prometheusUrl, '100 * sum by (service, namespace) (rate(http_request_errors_total[2m])) / clamp_min(sum by (service, namespace) (rate(http_requests_total{route!="/health"}[2m])), 0.0001)'),
    runPromInstant(cfg.prometheusUrl, '1000 * histogram_quantile(0.95, sum by (service, namespace, le) (rate(http_request_duration_seconds_bucket{route!="/health"}[5m])))'),
    runPromInstant(cfg.prometheusUrl, 'max by (service, namespace) (service_up)'),
    fetchJsonSafe(`${cfg.prometheusUrl}/api/v1/alerts`, 2_500)
  ]);

  if (!cpuCoresRes.ok && !podCpuRes.ok && !appRpsRes.ok) {
    return {
      available: false,
      collectedAt: new Date().toISOString(),
      error: cpuCoresRes.error ?? podCpuRes.error ?? "Prometheus unreachable",
      infrastructure: null,
      kubernetes: [],
      applications: [],
      firingAlerts: []
    };
  }

  const cpuCoresUsed = numVal(cpuCoresRes.result, 0);
  const cpuAllocatable = numVal(allocCpuRes.result, 0);
  const memUsedBytes = numVal(memBytesRes.result, 0);
  const memTotalBytes = numVal(machineMemRes.result, 0);

  const podMap = new Map<string, { namespace: string; pod: string; cpuCores: number; memoryMb: number; restarts: number }>();
  const ensurePod = (namespace: string, pod: string) => {
    const key = `${namespace}/${pod}`;
    let entry = podMap.get(key);
    if (!entry) {
      entry = { namespace, pod, cpuCores: 0, memoryMb: 0, restarts: 0 };
      podMap.set(key, entry);
    }
    return entry;
  };
  for (const s of podCpuRes.result) {
    if (!s.metric.pod) continue;
    ensurePod(s.metric.namespace ?? "default", s.metric.pod).cpuCores = Number(Number(s.value[1]).toFixed(4));
  }
  for (const s of podMemRes.result) {
    if (!s.metric.pod) continue;
    ensurePod(s.metric.namespace ?? "default", s.metric.pod).memoryMb = Number(Number(s.value[1]).toFixed(1));
  }
  for (const s of podRestartsRes.result) {
    if (!s.metric.pod) continue;
    ensurePod(s.metric.namespace ?? "default", s.metric.pod).restarts = Math.round(Number(s.value[1]) || 0);
  }

  const appMap = new Map<string, { service: string; namespace: string; up: boolean | null; rps: number; errorRatePercent: number; p95LatencyMs: number }>();
  const ensureApp = (service: string, namespace: string) => {
    const key = `${namespace}/${service}`;
    let entry = appMap.get(key);
    if (!entry) {
      entry = { service, namespace, up: null, rps: 0, errorRatePercent: 0, p95LatencyMs: 0 };
      appMap.set(key, entry);
    }
    return entry;
  };
  for (const s of serviceUpRes.result) {
    if (!s.metric.service) continue;
    ensureApp(s.metric.service, s.metric.namespace ?? "demo").up = Number(s.value[1]) >= 1;
  }
  for (const s of appRpsRes.result) {
    if (!s.metric.service) continue;
    ensureApp(s.metric.service, s.metric.namespace ?? "demo").rps = Number(Number(s.value[1]).toFixed(2));
  }
  for (const s of appErrRes.result) {
    if (!s.metric.service) continue;
    const val = Number(s.value[1]);
    ensureApp(s.metric.service, s.metric.namespace ?? "demo").errorRatePercent = Number.isFinite(val) ? Number(val.toFixed(2)) : 0;
  }
  for (const s of appP95Res.result) {
    if (!s.metric.service) continue;
    const val = Number(s.value[1]);
    ensureApp(s.metric.service, s.metric.namespace ?? "demo").p95LatencyMs = Number.isFinite(val) ? Math.round(val) : 0;
  }

  const rawAlerts = ((alertsRes.data as { data?: { alerts?: Array<Record<string, unknown>> } } | null)?.data?.alerts) ?? [];

  return {
    available: true,
    collectedAt: new Date().toISOString(),
    error: null,
    infrastructure: {
      cpuCoresUsed: Number(cpuCoresUsed.toFixed(3)),
      cpuCoresCapacity: Number(cpuAllocatable.toFixed(2)),
      cpuUtilizationPercent: cpuAllocatable > 0 ? Number(((cpuCoresUsed / cpuAllocatable) * 100).toFixed(1)) : 0,
      memoryUsedMb: Math.round(memUsedBytes / (1024 * 1024)),
      memoryCapacityMb: Math.round(memTotalBytes / (1024 * 1024)),
      memoryUtilizationPercent: memTotalBytes > 0 ? Number(((memUsedBytes / memTotalBytes) * 100).toFixed(1)) : 0,
      diskUsedGb: Number(numVal(fsUsageRes.result, 0).toFixed(2)),
      networkRxKbps: Number(numVal(netRxRes.result, 0).toFixed(2)),
      networkTxKbps: Number(numVal(netTxRes.result, 0).toFixed(2))
    },
    kubernetes: [...podMap.values()].sort((a, b) => b.memoryMb - a.memoryMb),
    applications: [...appMap.values()].sort((a, b) => a.service.localeCompare(b.service)),
    firingAlerts: rawAlerts.map((a) => ({
      name: String((a.labels as Record<string, unknown> | undefined)?.alertname ?? "unknown"),
      state: String(a.state ?? "unknown"),
      severity: String((a.labels as Record<string, unknown> | undefined)?.severity ?? "medium"),
      service: String((a.labels as Record<string, unknown> | undefined)?.service ?? (a.labels as Record<string, unknown> | undefined)?.pod ?? ""),
      namespace: String((a.labels as Record<string, unknown> | undefined)?.namespace ?? ""),
      summary: String((a.annotations as Record<string, unknown> | undefined)?.summary ?? "")
    }))
  };
}

export async function queryLokiLogs(params: z.infer<typeof lokiQuerySchema>) {
  const cfg = resolveObservabilityConfig();
  if (!cfg.lokiUrl) {
    return { available: false, error: "LOKI_URL not configured", entries: [], labels: [] };
  }

  const selectors: string[] = [];
  const ns = safeLabel(params.namespace);
  const svc = safeLabel(params.service);
  const pod = safeLabel(params.pod);
  if (ns) selectors.push(`namespace="${ns}"`);
  if (svc) selectors.push(`service="${svc}"`);
  if (pod) selectors.push(`pod="${pod}"`);
  if (selectors.length === 0) selectors.push('namespace=~".+"');

  let logql = `{${selectors.join(",")}}`;
  if (params.search?.trim()) {
    logql += ` |= "${escapeLogqlLiteral(params.search.trim())}"`;
  }
  if (params.severity && params.severity !== "all") {
    logql += ` |~ "(?i)${params.severity === "warn" ? "(warn|warning)" : params.severity}"`;
  }

  const endNs = BigInt(Date.now()) * 1_000_000n;
  const startNs = endNs - BigInt(params.lookbackMinutes) * 60n * 1_000_000_000n;
  const url = `${cfg.lokiUrl}/loki/api/v1/query_range?query=${encodeURIComponent(logql)}&start=${startNs}&end=${endNs}&limit=${params.limit}&direction=BACKWARD`;
  const [res, labelsRes] = await Promise.all([
    fetchJsonSafe(url, 3_500),
    fetchJsonSafe(`${cfg.lokiUrl}/loki/api/v1/labels`, 2_000)
  ]);

  if (!res.ok) {
    return { available: false, error: res.error ?? "Loki unreachable", entries: [], labels: [] };
  }

  const streams = ((res.data as { data?: { result?: Array<{ stream: Record<string, string>; values: Array<[string, string]> }> } } | null)?.data?.result) ?? [];
  const entries: Array<{
    timestamp: string;
    namespace: string;
    pod: string;
    container: string;
    service: string;
    level: string;
    traceId?: string;
    message: string;
  }> = [];

  for (const stream of streams) {
    const labels = stream.stream ?? {};
    for (const [tsNs, rawLine] of stream.values ?? []) {
      const ms = Number(BigInt(tsNs) / 1_000_000n);
      let level = labels.level ?? labels.severity ?? "info";
      let msg = rawLine;
      let traceId: string | undefined;
      let service = labels.service ?? labels.app ?? labels.container ?? "unknown";
      try {
        const parsed = JSON.parse(rawLine) as Record<string, unknown>;
        if (typeof parsed.level === "string" || typeof parsed.level === "number") {
          const lv = String(parsed.level).toLowerCase();
          level = lv === "50" ? "error" : lv === "40" ? "warn" : lv;
        }
        if (typeof parsed.service === "string") service = parsed.service;
        if (typeof parsed.traceId === "string") traceId = parsed.traceId;
        else if (typeof parsed.trace_id === "string") traceId = parsed.trace_id;
        if (typeof parsed.msg === "string") msg = parsed.msg;
        else if (typeof parsed.message === "string") msg = parsed.message;
        else if (typeof parsed.event === "string") msg = `${parsed.event} (${parsed.path ?? parsed.status ?? ""})`.trim();
      } catch {
        // Plain text log line
      }
      entries.push({
        timestamp: Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString(),
        namespace: labels.namespace ?? "unknown",
        pod: labels.pod ?? "unknown",
        container: labels.container ?? "unknown",
        service,
        level: level.toLowerCase(),
        traceId,
        message: redactSensitiveText(msg).slice(0, 600)
      });
    }
  }
  entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  const labelNames = ((labelsRes.data as { data?: string[] } | null)?.data) ?? [];
  return {
    available: true,
    error: null,
    query: logql,
    labels: labelNames,
    entries: entries.slice(0, params.limit)
  };
}

export async function queryTempoTraces(params: z.infer<typeof tempoSearchSchema>) {
  const cfg = resolveObservabilityConfig();
  if (!cfg.tempoUrl) {
    return { available: false, error: "TEMPO_URL not configured", traces: [] };
  }
  const end = Math.floor(Date.now() / 1000);
  const start = end - params.lookbackMinutes * 60;
  const searchParams = new URLSearchParams({
    start: String(start),
    end: String(end),
    limit: String(params.limit)
  });
  const svc = safeLabel(params.service);
  if (svc) searchParams.set("tags", `service.name=${svc}`);

  const res = await fetchJsonSafe(`${cfg.tempoUrl}/api/search?${searchParams.toString()}`, 3_500);
  if (!res.ok) {
    return { available: false, error: res.error ?? "Tempo unreachable", traces: [] };
  }
  const traces = ((res.data as { traces?: Array<Record<string, unknown>> } | null)?.traces) ?? [];
  return {
    available: true,
    error: null,
    traces: traces.map((t) => ({
      traceID: String(t.traceID ?? ""),
      rootServiceName: String(t.rootServiceName ?? "unknown"),
      rootTraceName: String(t.rootTraceName ?? "span"),
      startTimeUnixNano: String(t.startTimeUnixNano ?? "0"),
      durationMs: Number(t.durationMs ?? 0),
      spanSetCount: Number((t.spanSet as { matched?: number } | undefined)?.matched ?? 0),
      errorCount: Number(t.errorCount ?? 0)
    }))
  };
}

export async function getTempoTraceById(traceId: string) {
  const cfg = resolveObservabilityConfig();
  if (!SAFE_TRACE_ID_RE.test(traceId)) {
    return { available: true, found: false, error: "Invalid traceId format", spans: [], correlatedLogs: [] };
  }
  if (!cfg.tempoUrl) {
    return { available: false, found: false, error: "TEMPO_URL not configured", spans: [], correlatedLogs: [] };
  }

  const [traceRes, logsRes] = await Promise.all([
    fetchJsonSafe(`${cfg.tempoUrl}/api/traces/${encodeURIComponent(traceId.toLowerCase())}`, 3_500),
    cfg.lokiUrl
      ? queryLokiLogs({ severity: "all", search: traceId.toLowerCase(), limit: 30, lookbackMinutes: 120 })
      : Promise.resolve({ available: false, error: "LOKI_URL not configured", entries: [], labels: [] })
  ]);

  if (!traceRes.ok) {
    return {
      available: traceRes.status === 404,
      found: false,
      error: traceRes.status === 404 ? "Trace not found in Tempo" : (traceRes.error ?? "Tempo unreachable"),
      spans: [],
      correlatedLogs: logsRes.entries
    };
  }

  type OtlpSpan = {
    traceId?: string;
    spanId?: string;
    parentSpanId?: string;
    name?: string;
    kind?: number;
    startTimeUnixNano?: string;
    endTimeUnixNano?: string;
    status?: { code?: number; message?: string };
    attributes?: Array<{ key: string; value?: Record<string, unknown> }>;
  };
  type OtlpBatch = {
    resource?: { attributes?: Array<{ key: string; value?: Record<string, unknown> }> };
    scopeSpans?: Array<{ spans?: OtlpSpan[] }>;
  };

  const batches = ((traceRes.data as { batches?: OtlpBatch[] } | null)?.batches) ?? [];
  const spans: Array<{
    spanId: string;
    parentSpanId: string | null;
    serviceName: string;
    operationName: string;
    durationMs: number;
    statusCode: number;
    errorMessage?: string;
    attributes: Record<string, string>;
  }> = [];

  for (const batch of batches) {
    const resAttrs = batch.resource?.attributes ?? [];
    const serviceAttr = resAttrs.find((a) => a.key === "service.name");
    const serviceName = String(serviceAttr?.value?.stringValue ?? "unknown");
    for (const scopeSpan of batch.scopeSpans ?? []) {
      for (const s of scopeSpan.spans ?? []) {
        const startNs = Number(s.startTimeUnixNano ?? 0);
        const endNs = Number(s.endTimeUnixNano ?? startNs);
        const durationMs = Math.max(0, Number(((endNs - startNs) / 1_000_000).toFixed(2)));
        const attrs: Record<string, string> = {};
        for (const attr of s.attributes ?? []) {
          const valObj = attr.value ?? {};
          const raw = valObj.stringValue ?? valObj.intValue ?? valObj.boolValue ?? "";
          attrs[attr.key] = String(raw);
        }
        spans.push({
          spanId: String(s.spanId ?? ""),
          parentSpanId: s.parentSpanId ? String(s.parentSpanId) : null,
          serviceName,
          operationName: String(s.name ?? "span"),
          durationMs,
          statusCode: Number(s.status?.code ?? 0),
          errorMessage: s.status?.message,
          attributes: attrs
        });
      }
    }
  }

  return {
    available: true,
    found: spans.length > 0,
    error: null,
    traceId: traceId.toLowerCase(),
    spans,
    correlatedLogs: logsRes.entries
  };
}

