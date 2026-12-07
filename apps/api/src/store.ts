import { randomUUID } from "node:crypto";
import type {
  AnomalyAlert,
  AuditEntry,
  DashboardSnapshot,
  DependencyEdge,
  DetectionThresholds,
  Incident,
  KnowledgeEntry,
  KubernetesFinding,
  KubernetesOverview,
  OperationMetric,
  PostIncidentReport,
  ProbeTarget,
  PrometheusAlertRecord,
  RemediationMode,
  RenderHookStatus,
  SentinelSettings,
  ServiceHealth,
  Severity,
  SimulationState,
  SystemLogEntry,
  TelemetryDashboard,
  TelemetryPoint,
  TimelineEvent
} from "./types.js";
import { cleanLogLines, maskSecretUrl, sanitizeText } from "./security.js";

type TelemetrySample = {
  at: number;
  namespace: string;
  latencyMs: number;
  success: boolean;
  status: number;
  kind: "request" | "heartbeat";
  cpuPercent: number;
  memoryPercent: number;
  dbErrorRate: number;
  rps: number;
};

export const DEFAULT_DEPENDENCY_EDGES: DependencyEdge[] = [
  { from: "ride-gateway", to: "driver-service", protocol: "HTTP/JSON" },
  { from: "ride-gateway", to: "pricing-service", protocol: "HTTP/JSON" },
  { from: "ride-gateway", to: "payment-service", protocol: "HTTP/JSON" },
  { from: "driver-service", to: "postgres-db", protocol: "TCP/5432" },
  { from: "driver-service", to: "redis-cache", protocol: "RESP/6379" },
  { from: "pricing-service", to: "redis-cache", protocol: "RESP/6379" },
  { from: "payment-service", to: "postgres-db", protocol: "TCP/5432" }
];

const now = () => new Date().toISOString();
const timeline = (stage: TimelineEvent["stage"], message: string, state: TimelineEvent["state"] = "complete"): TimelineEvent => ({ at: now(), stage, message, state });
const numberFromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const boundedNumberFromEnv = (name: string, fallback: number, maximum: number) =>
  Math.min(numberFromEnv(name, fallback), maximum);

const telemetryWindowMs = numberFromEnv("TELEMETRY_WINDOW_MS", 15_000);
const telemetryHistoryWindowMs = numberFromEnv("TELEMETRY_HISTORY_WINDOW_MS", 30 * 60_000);
const telemetryWindowMaxSamples = boundedNumberFromEnv("TELEMETRY_WINDOW_MAX_SAMPLES", 1_500, 5_000);
const telemetryHistoryMaxSamples = boundedNumberFromEnv("TELEMETRY_HISTORY_MAX_SAMPLES", 1_200, 3_000);
const maxTrackedServices = boundedNumberFromEnv("TELEMETRY_MAX_SERVICES", 32, 100);
const maxRetainedIncidents = 200;
const maxRetainedReports = 200;
const maxKnowledgeEntries = 100;
const maxProbeTargets = 100;
const telemetryBucketMs = numberFromEnv("TELEMETRY_BUCKET_MS", 10_000);
const heartbeatStaleMs = numberFromEnv("SENTINEL_HEARTBEAT_STALE_MS", 25_000);
const apdexTargetMs = numberFromEnv("SENTINEL_APDEX_TARGET_MS", 500);
const autoAlertMinimumSamples = numberFromEnv("AUTO_ALERT_MINIMUM_SAMPLES", 12);
const autoAlertCooldownMs = numberFromEnv("AUTO_ALERT_COOLDOWN_MS", 30_000);

type StoreCallbacks = {
  onIncident?: (incident: Incident) => void;
  onTelemetry?: (sample: { service: string; namespace: string; at: number; latencyMs: number; success: boolean; status: number }) => void;
  onReport?: (report: PostIncidentReport) => void;
  onSettings?: (settings: SentinelSettings) => void;
};

const defaultSettings = (): SentinelSettings => ({
  remediationMode: "autonomous",
  killSwitch: false,
  allowedActions: ["scale", "restart", "rollback"],
  allowedNamespaces: (process.env.SENTINEL_ALLOWED_NAMESPACES ?? "demo,staging").split(",").map((value) => value.trim()).filter(Boolean),
  verificationRequired: true,
  escalationOnFailure: true,
  analyzerUrl: process.env.ANALYZER_URL,
  updatedAt: now()
});

const defaultThresholds = (): DetectionThresholds => ({
  p95LatencyMs: numberFromEnv("SENTINEL_P95_SLO_MS", 2_500),
  errorRatePercent: numberFromEnv("SENTINEL_ERROR_RATE_SLO", 5),
  cpuPercent: numberFromEnv("SENTINEL_CPU_SLO", 85),
  memoryPercent: numberFromEnv("SENTINEL_MEMORY_SLO", 85),
  dbErrorRatePercent: numberFromEnv("SENTINEL_DB_ERROR_SLO", 2)
});

function trimOldestEntries<K, V>(map: Map<K, V>, maximum: number): void {
  while (map.size > maximum) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

export class TelemetryCapacityError extends Error {
  constructor() {
    super("Sentinel has reached its configured service limit; remove an old service or increase TELEMETRY_MAX_SERVICES.");
    this.name = "TelemetryCapacityError";
  }
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function madZScore(history: number[], current: number): { baseline: number; zScore: number } {
  if (history.length < 3) return { baseline: history.length ? median(history) : current, zScore: 0 };
  const med = median(history);
  const absDevs = history.map((v) => Math.abs(v - med));
  const mad = median(absDevs);
  const scale = mad > 1e-6 ? mad : Math.max(1e-6, Math.abs(med) * 0.05);
  return { baseline: Number(med.toFixed(2)), zScore: Number(((0.6745 * Math.abs(current - med)) / scale).toFixed(2)) };
}

function linearSlope(series: number[]): number {
  const n = series.length;
  if (n < 3) return 0;
  const xMean = (n - 1) / 2;
  const yMean = series.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    num += (i - xMean) * (series[i]! - yMean);
    den += (i - xMean) ** 2;
  }
  return den > 1e-9 ? Number((num / den).toFixed(3)) : 0;
}

export class IncidentStore {
  private readonly incidents = new Map<string, Incident>();
  private readonly telemetry = new Map<string, TelemetrySample[]>();
  private readonly telemetryHistory = new Map<string, TelemetrySample[]>();
  private readonly lastSeen = new Map<string, number>();
  private readonly serviceNamespaces = new Map<string, string>();
  private readonly alertCooldowns = new Map<string, number>();
  private readonly reportHistory = new Map<string, PostIncidentReport>();
  private readonly logs: SystemLogEntry[] = [];
  private readonly serviceLogs = new Map<string, string[]>();
  private readonly knowledgeBase = new Map<string, KnowledgeEntry>();
  private readonly prometheusAlerts: PrometheusAlertRecord[] = [];
  private readonly probeTargets = new Map<string, ProbeTarget>();
  private runtimeRenderHookUrl: string | undefined = undefined;
  private renderHookLastTest: Partial<RenderHookStatus> = {};
  private readonly deploys: Array<{ service: string; version: string; timestamp: string }> = [
    { service: "ride-gateway", version: "v3.2.0", timestamp: now() },
    { service: "driver-service", version: "v3.1.4", timestamp: now() },
    { service: "pricing-service", version: "v3.0.2", timestamp: now() },
    { service: "payment-service", version: "v3.4.1", timestamp: now() }
  ];
  private settings = defaultSettings();
  private thresholds = defaultThresholds();
  private k8sOverview?: KubernetesOverview;
  private extraContextProvider?: () => {
    simulations: SimulationState[];
    auditLog: AuditEntry[];
    auditIntegrity: { valid: boolean; checkedCount: number };
    security: DashboardSnapshot["security"];
  };

  constructor(private readonly callbacks: StoreCallbacks = {}) {}

  setDashboardExtrasProvider(
    provider: () => {
      simulations: SimulationState[];
      auditLog: AuditEntry[];
      auditIntegrity: { valid: boolean; checkedCount: number };
      security: DashboardSnapshot["security"];
    }
  ): void {
    this.extraContextProvider = provider;
  }

  hydrate(input: { incidents: Incident[]; reports: PostIncidentReport[]; settings: SentinelSettings; telemetry: Array<{ service: string; namespace?: string; at: number; latencyMs: number; success: boolean; status: number }> }): void {
    for (const incident of [...input.incidents].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-maxRetainedIncidents)) {
      this.incidents.set(incident.id, incident);
    }
    for (const report of [...input.reports].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-maxRetainedReports)) {
      this.reportHistory.set(report.incidentId, report);
    }
    this.settings = input.settings;

    const restored = new Map<string, TelemetrySample[]>();
    for (const sample of [...input.telemetry].sort((a, b) => a.at - b.at)) {
      if (!restored.has(sample.service) && restored.size >= maxTrackedServices) continue;
      const telemetry: TelemetrySample = {
        ...sample,
        namespace: sample.namespace ?? "demo",
        kind: "request",
        cpuPercent: 0,
        memoryPercent: 0,
        dbErrorRate: 0,
        rps: 0
      };
      const history = restored.get(sample.service) ?? [];
      history.push(telemetry);
      restored.set(sample.service, history);
      this.lastSeen.set(sample.service, Math.max(this.lastSeen.get(sample.service) ?? 0, sample.at));
      this.serviceNamespaces.set(sample.service, telemetry.namespace);
    }
    for (const [service, history] of restored) {
      this.telemetry.set(service, this.trim(history));
      this.telemetryHistory.set(service, this.trimHistory(history));
    }
  }

  appendLog(entry: { level: SystemLogEntry["level"]; service: string; source: string; message: string }): void {
    const safeMessage = cleanLogLines([entry.message]).lines[0] ?? entry.message;
    const record: SystemLogEntry = {
      id: `LOG-${randomUUID().slice(0, 8).toUpperCase()}`,
      timestamp: now(),
      ...entry,
      message: safeMessage
    };
    this.logs.unshift(record);
    if (this.logs.length > 250) this.logs.length = 250;

    const svcLogs = this.serviceLogs.get(entry.service) ?? [];
    svcLogs.unshift(`${record.timestamp} [${entry.level.toUpperCase()}] ${safeMessage}`);
    if (svcLogs.length > 30) svcLogs.length = 30;
    this.serviceLogs.set(entry.service, svcLogs);
    trimOldestEntries(this.serviceLogs, maxTrackedServices);
  }

  listLogs(limit = 80): SystemLogEntry[] {
    return this.logs.slice(0, limit);
  }

  getThresholds(): DetectionThresholds {
    return { ...this.thresholds };
  }

  setThresholds(next: Partial<DetectionThresholds>): DetectionThresholds {
    this.thresholds = { ...this.thresholds, ...next };
    return this.getThresholds();
  }

  markHeartbeatStale(service: string, namespace: string): void {
    if (!this.canTrackService(service)) throw new TelemetryCapacityError();
    const staleAt = Date.now() - heartbeatStaleMs - 2_000;
    this.lastSeen.set(service, staleAt);
    this.serviceNamespaces.set(service, namespace);
    this.telemetry.set(service, []);
    this.appendLog({
      level: "error",
      service,
      source: "heartbeat-watchdog",
      message: `Service ${service} in ${namespace} stopped reporting heartbeats`
    });
  }

  create(input: {
    title: string;
    severity: Severity;
    service: string;
    environment?: string;
    signal: string;
    detectionMethod?: Incident["detectionMethod"];
    detectedAt?: string;
    detectionLatencyMs?: number;
  }): Incident {
    const detectedAt = input.detectedAt ?? now();
    const blast = this.computeBlastRadius(input.service);
    const incident: Incident = {
      id: `INC-${randomUUID().slice(0, 8).toUpperCase()}`,
      title: input.title,
      severity: input.severity,
      status: "investigating",
      service: input.service,
      environment: input.environment ?? "demo",
      signal: input.signal,
      createdAt: now(),
      updatedAt: now(),
      detectedAt,
      detectionMethod: input.detectionMethod ?? "manual",
      detectionLatencyMs: input.detectionLatencyMs ?? 12,
      correlatedSignals: [input.signal],
      blastRadius: blast,
      recoveryProgress: 8,
      timeline: [timeline("observe", "Incident created from live telemetry signal")],
      approval: this.settings.remediationMode === "approval_required"
        ? { mode: "approval_required", status: "pending", requestedAt: now() }
        : { mode: "autonomous", status: "not_required" }
    };
    this.incidents.set(incident.id, incident);
    trimOldestEntries(this.incidents, maxRetainedIncidents);
    this.callbacks.onIncident?.(incident);
    return incident;
  }

  computeBlastRadius(service: string): {
    service: string[];
    upstreamCallers: string[];
    downstreamDependencies: string[];
    affectedServices: string[];
  } {
    const downstream = DEFAULT_DEPENDENCY_EDGES.filter((e) => e.from === service).map((e) => e.to);
    const upstream = DEFAULT_DEPENDENCY_EDGES.filter((e) => e.to === service).map((e) => e.from);
    const affected = [...new Set([service, ...upstream])];
    return {
      service: [service],
      upstreamCallers: upstream,
      downstreamDependencies: downstream,
      affectedServices: affected
    };
  }

  list(): Incident[] {
    return [...this.incidents.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Incident | undefined {
    return this.incidents.get(id);
  }

  update(id: string, change: Partial<Incident>): Incident | undefined {
    const incident = this.incidents.get(id);
    if (!incident) return undefined;
    const next = { ...incident, ...change, updatedAt: now() };
    this.incidents.set(id, next);
    this.callbacks.onIncident?.(next);
    return next;
  }

  addTimeline(id: string, event: TimelineEvent): Incident | undefined {
    const incident = this.incidents.get(id);
    if (!incident) return undefined;
    incident.timeline.push(event);
    incident.updatedAt = now();
    this.callbacks.onIncident?.(incident);
    return incident;
  }

  recordKnowledge(incident: Incident): void {
    const investigation = incident.investigation;
    if (!investigation) return;
    const action = investigation.plan.action;
    const cause = investigation.diagnosis?.candidates?.[0]?.cause ?? investigation.rootCause.slice(0, 64);
    const key = `${incident.service}:${cause}:${action}`;
    const existing = this.knowledgeBase.get(key);
    const recovered = incident.status === "resolved";
    const durationSec = Math.max(1, Math.round((new Date(incident.updatedAt).getTime() - new Date(incident.createdAt).getTime()) / 1000));
    if (!existing) {
      this.knowledgeBase.set(key, {
        id: `KB-${randomUUID().slice(0, 6).toUpperCase()}`,
        service: incident.service,
        cause,
        action,
        resolutionCount: 1,
        successCount: recovered ? 1 : 0,
        successRate: recovered ? 100 : 0,
        avgRecoverySeconds: durationSec,
        lastResolvedAt: incident.updatedAt,
        preventionAdvice: investigation.diagnosis?.preventionRecommendation ?? "Verify policy bounds and SLO monitors."
      });
      trimOldestEntries(this.knowledgeBase, maxKnowledgeEntries);
    } else {
      const nextCount = existing.resolutionCount + 1;
      const nextSuccess = existing.successCount + (recovered ? 1 : 0);
      existing.resolutionCount = nextCount;
      existing.successCount = nextSuccess;
      existing.successRate = Math.round((nextSuccess / nextCount) * 100);
      existing.avgRecoverySeconds = Math.round((existing.avgRecoverySeconds * (nextCount - 1) + durationSec) / nextCount);
      existing.lastResolvedAt = incident.updatedAt;
      if (investigation.diagnosis?.preventionRecommendation) {
        existing.preventionAdvice = investigation.diagnosis.preventionRecommendation;
      }
    }
  }

  listKnowledge(service?: string): KnowledgeEntry[] {
    const all = [...this.knowledgeBase.values()].sort((a, b) => b.lastResolvedAt.localeCompare(a.lastResolvedAt));
    return service ? all.filter((k) => k.service === service) : all;
  }

  ingestTelemetry(input: {
    service: string;
    namespace: string;
    latencyMs: number;
    success: boolean;
    status: number;
    kind: "request" | "heartbeat";
    cpuPercent?: number;
    memoryPercent?: number;
    dbErrorRate?: number;
    rps?: number;
    logLine?: string;
    source?: string;
  }): ServiceHealth {
    if (!this.canTrackService(input.service)) throw new TelemetryCapacityError();
    const samples = this.telemetry.get(input.service) ?? [];
    const receivedAt = Date.now();
    const sample: TelemetrySample = {
      at: receivedAt,
      namespace: input.namespace,
      latencyMs: input.latencyMs,
      success: input.success,
      status: input.status,
      kind: input.kind,
      cpuPercent: input.cpuPercent ?? 0,
      memoryPercent: input.memoryPercent ?? 0,
      dbErrorRate: input.dbErrorRate ?? 0,
      rps: input.rps ?? 0
    };
    samples.push(sample);
    this.lastSeen.set(input.service, receivedAt);
    this.serviceNamespaces.set(input.service, input.namespace);
    this.telemetry.set(input.service, this.trim(samples));

    if (input.logLine) {
      this.appendLog({
        level: input.success ? "info" : "error",
        service: input.service,
        source: input.source ?? "telemetry",
        message: input.logLine
      });
    }

    if (input.kind === "request") {
      const history = this.telemetryHistory.get(input.service) ?? [];
      history.push(sample);
      this.telemetryHistory.set(input.service, this.trimHistory(history));
      this.callbacks.onTelemetry?.({ service: input.service, namespace: input.namespace, at: receivedAt, latencyMs: input.latencyMs, success: input.success, status: input.status });
    }
    return this.serviceHealth(input.service)!;
  }

  /** Clear the short rolling SLO window (e.g., on container/sandbox heal) while retaining long history. */
  resetTelemetryWindow(service: string): void {
    this.telemetry.delete(service);
    this.lastSeen.set(service, Date.now());
  }

  serviceContext(service: string): Record<string, unknown> {
    const history = (this.telemetryHistory.get(service) ?? []).slice(-20);
    return {
      series: {
        p95LatencyMs: history.map((s) => s.latencyMs),
        cpuPercent: history.map((s) => s.cpuPercent),
        memoryPercent: history.map((s) => s.memoryPercent),
        dbErrorRate: history.map((s) => s.dbErrorRate)
      },
      logs: this.serviceLogs.get(service) ?? [],
      recentDeploys: this.deploys.filter((d) => d.service === service),
      historicalIncidents: this.listKnowledge(service)
    };
  }

  evaluateAnomalies(service: string, current: { p95: number; errorRate: number; cpuPercent: number; memoryPercent: number; dbErrorRate: number }): AnomalyAlert[] {
    const history = (this.telemetryHistory.get(service) ?? []).slice(-20);
    const alerts: AnomalyAlert[] = [];
    const checks: Array<{ metric: string; current: number; threshold: number; minSignificant: number; unit: string; series: number[] }> = [
      { metric: "p95LatencyMs", current: current.p95, threshold: this.thresholds.p95LatencyMs, minSignificant: 250, unit: "ms", series: history.map((s) => s.latencyMs) },
      { metric: "errorRate", current: current.errorRate, threshold: this.thresholds.errorRatePercent, minSignificant: 2, unit: "%", series: history.map((s) => (s.success ? 0 : 100)) },
      { metric: "cpuPercent", current: current.cpuPercent, threshold: this.thresholds.cpuPercent, minSignificant: 35, unit: "%", series: history.map((s) => s.cpuPercent) },
      { metric: "memoryPercent", current: current.memoryPercent, threshold: this.thresholds.memoryPercent, minSignificant: 45, unit: "%", series: history.map((s) => s.memoryPercent) },
      { metric: "dbErrorRate", current: current.dbErrorRate, threshold: this.thresholds.dbErrorRatePercent, minSignificant: 1, unit: "%", series: history.map((s) => s.dbErrorRate) }
    ];

    for (const check of checks) {
      const lagged = check.series.length > 3 ? check.series.slice(0, -1) : check.series;
      const { baseline, zScore } = madZScore(lagged, check.current);
      const slope = linearSlope(check.series.slice(-10));
      if (check.current >= check.threshold) {
        alerts.push({
          metric: check.metric,
          detectionType: "threshold",
          currentValue: Number(check.current.toFixed(2)),
          baselineMedian: baseline,
          madZScore: zScore,
          slopePerSample: slope,
          predictedBreachMinutes: 0,
          severity: check.current >= check.threshold * 1.25 ? "critical" : "high",
          detail: `${check.metric}=${check.current.toFixed(1)}${check.unit} breached threshold ${check.threshold}${check.unit}`,
          detectedAt: now()
        });
      } else if (zScore >= 4.0 && check.current > baseline * 1.4 && check.current >= check.minSignificant && check.series.length >= 6) {
        alerts.push({
          metric: check.metric,
          detectionType: "statistical-anomaly",
          currentValue: Number(check.current.toFixed(2)),
          baselineMedian: baseline,
          madZScore: zScore,
          slopePerSample: slope,
          predictedBreachMinutes: null,
          severity: zScore >= 6.5 ? "high" : "medium",
          detail: `${check.metric}=${check.current.toFixed(1)}${check.unit} anomalous vs median ${baseline}${check.unit} (z=${zScore})`,
          detectedAt: now()
        });
      } else if (slope > 0 && check.current > check.threshold * 0.6 && check.series.length >= 5) {
        const samplesToBreach = (check.threshold - check.current) / slope;
        const minsToBreach = Number(((samplesToBreach * 10) / 60).toFixed(1));
        if (minsToBreach > 0 && minsToBreach <= 12) {
          alerts.push({
            metric: check.metric,
            detectionType: "predictive-ai",
            currentValue: Number(check.current.toFixed(2)),
            baselineMedian: baseline,
            madZScore: zScore,
            slopePerSample: slope,
            predictedBreachMinutes: minsToBreach,
            severity: minsToBreach <= 4 ? "medium" : "low",
            detail: `Predictive trend: ${check.metric} projected to breach ${check.threshold}${check.unit} in ~${minsToBreach}m`,
            detectedAt: now()
          });
        }
      }
    }
    return alerts;
  }

  serviceHealth(service: string): ServiceHealth | undefined {
    const samples = this.telemetry.get(service);
    if (!samples?.length && !this.lastSeen.has(service)) return undefined;
    const current = this.trim(samples ?? []);
    this.telemetry.set(service, current);
    const activeSim = this.extraContextProvider?.().simulations.find((s) => s.service === service && s.active);

    if (!current.length) {
      const lastSeen = this.lastSeen.get(service)!;
      return {
        name: service,
        namespace: this.serviceNamespaces.get(service) ?? "demo",
        health: Date.now() - lastSeen >= heartbeatStaleMs ? "critical" : "healthy",
        latency: 0,
        errorRate: 0,
        cpuPercent: 0,
        memoryPercent: 0,
        dbErrorRate: 0,
        rps: 0,
        requestCount: 0,
        lastSeen: new Date(lastSeen).toISOString(),
        simulationActive: Boolean(activeSim),
        activeScenario: activeSim?.scenario
      };
    }

    const requests = current.filter((sample) => sample.kind === "request");
    if (!requests.length) {
      return {
        name: service,
        namespace: this.serviceNamespaces.get(service) ?? "demo",
        health: "healthy",
        latency: 0,
        errorRate: 0,
        cpuPercent: 0,
        memoryPercent: 0,
        dbErrorRate: 0,
        rps: 0,
        requestCount: 0,
        lastSeen: new Date(current.at(-1)?.at ?? Date.now()).toISOString(),
        simulationActive: Boolean(activeSim),
        activeScenario: activeSim?.scenario
      };
    }

    const latencies = requests.map((sample) => sample.latencyMs).sort((a, b) => a - b);
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0;
    const errors = requests.filter((sample) => !sample.success).length;
    const errorRate = Number(((errors / requests.length) * 100).toFixed(2));
    const latest = requests.at(-1)!;
    const cpuPercent = Number((requests.reduce((a, b) => a + b.cpuPercent, 0) / requests.length).toFixed(1));
    const memoryPercent = Number(Math.max(...requests.map((s) => s.memoryPercent)).toFixed(1));
    const dbErrorRate = Number((requests.reduce((a, b) => a + b.dbErrorRate, 0) / requests.length).toFixed(1));
    const rps = Number((latest.rps || requests.length / (telemetryWindowMs / 1000)).toFixed(1));

    const anomalies = this.evaluateAnomalies(service, { p95, errorRate, cpuPercent, memoryPercent, dbErrorRate });

    const isCritical =
      errorRate >= 20 ||
      p95 >= this.thresholds.p95LatencyMs ||
      cpuPercent >= this.thresholds.cpuPercent ||
      memoryPercent >= this.thresholds.memoryPercent ||
      dbErrorRate >= this.thresholds.dbErrorRatePercent;
    const isDegraded =
      !isCritical &&
      (errorRate >= this.thresholds.errorRatePercent ||
        p95 >= this.thresholds.p95LatencyMs * 0.7 ||
        cpuPercent >= this.thresholds.cpuPercent * 0.8 ||
        memoryPercent >= this.thresholds.memoryPercent * 0.85 ||
        anomalies.some((a) => a.detectionType === "statistical-anomaly" || a.detectionType === "predictive-ai"));

    const health: ServiceHealth["health"] = isCritical ? "critical" : isDegraded ? "degraded" : "healthy";
    return {
      name: service,
      namespace: this.serviceNamespaces.get(service) ?? "demo",
      health,
      latency: Math.round(p95),
      errorRate,
      cpuPercent,
      memoryPercent,
      dbErrorRate,
      rps,
      requestCount: requests.length,
      lastSeen: new Date(current.at(-1)?.at ?? Date.now()).toISOString(),
      simulationActive: Boolean(activeSim),
      activeScenario: activeSim?.scenario,
      anomalies
    };
  }

  shouldCreateAutoIncident(health: ServiceHealth): boolean {
    if (health.health !== "critical" || health.requestCount < autoAlertMinimumSamples) return false;
    const hasUnresolvedIncident = this.list().some((incident) => incident.service === health.name && incident.status !== "resolved");
    if (hasUnresolvedIncident) return false;
    const lastAlert = this.alertCooldowns.get(health.name) ?? 0;
    if (Date.now() - lastAlert < autoAlertCooldownMs) return false;

    // Alert correlation: if a downstream dependency ALREADY has an active unresolved incident,
    // correlate this upstream symptom onto that downstream incident rather than creating duplicates.
    const downstreamDeps = DEFAULT_DEPENDENCY_EDGES.filter((e) => e.from === health.name).map((e) => e.to);
    const rootIncident = this.list().find((inc) => inc.status !== "resolved" && downstreamDeps.includes(inc.service));
    if (rootIncident) {
      const correlatedSignal = `${health.name} upstream degradation (p95=${health.latency}ms, errorRate=${health.errorRate}%) correlated with ${rootIncident.service}`;
      const existing = rootIncident.correlatedSignals ?? [];
      if (!existing.includes(correlatedSignal)) {
        this.update(rootIncident.id, { correlatedSignals: [...existing, correlatedSignal] });
      }
      return false;
    }

    this.alertCooldowns.set(health.name, Date.now());
    trimOldestEntries(this.alertCooldowns, maxRetainedIncidents);
    return true;
  }

  staleServices(): ServiceHealth[] {
    const stale: ServiceHealth[] = [];
    for (const service of this.lastSeen.keys()) {
      const health = this.serviceHealth(service);
      if (health?.health === "critical" && health.requestCount === 0) stale.push(health);
    }
    return stale;
  }

  setKubernetesOverview(overview: KubernetesOverview): void {
    this.k8sOverview = overview;
  }

  getKubernetesOverview(): KubernetesOverview | undefined {
    return this.k8sOverview;
  }

  shouldCreatePrometheusAlertIncident(service: string, namespace: string, signal: string): { create: boolean; correlatedIncidentId?: string } {
    const existingOpen = this.list().find((inc) => inc.service === service && inc.status !== "resolved");
    if (existingOpen) {
      const existingSignals = existingOpen.correlatedSignals ?? [];
      if (!existingSignals.includes(signal)) {
        this.update(existingOpen.id, { correlatedSignals: [...existingSignals, signal] });
      }
      return { create: false, correlatedIncidentId: existingOpen.id };
    }
    const downstreamDeps = DEFAULT_DEPENDENCY_EDGES.filter((e) => e.from === service).map((e) => e.to);
    const rootIncident = this.list().find((inc) => inc.status !== "resolved" && downstreamDeps.includes(inc.service));
    if (rootIncident) {
      const existingSignals = rootIncident.correlatedSignals ?? [];
      if (!existingSignals.includes(signal)) {
        this.update(rootIncident.id, { correlatedSignals: [...existingSignals, signal] });
      }
      return { create: false, correlatedIncidentId: rootIncident.id };
    }
    const cooldownKey = `prom:${namespace}:${service}`;
    const lastAlert = this.alertCooldowns.get(cooldownKey) ?? 0;
    if (Date.now() - lastAlert < autoAlertCooldownMs) {
      return { create: false };
    }
    this.alertCooldowns.set(cooldownKey, Date.now());
    trimOldestEntries(this.alertCooldowns, maxRetainedIncidents);
    return { create: true };
  }

  recordPrometheusAlert(alert: PrometheusAlertRecord): void {
    const existingIdx = this.prometheusAlerts.findIndex((item) => item.fingerprint === alert.fingerprint && item.status === "firing");
    if (alert.status === "resolved" && existingIdx >= 0) {
      this.prometheusAlerts[existingIdx] = alert;
      return;
    }
    this.prometheusAlerts.unshift(alert);
    if (this.prometheusAlerts.length > 200) this.prometheusAlerts.length = 200;
  }

  listPrometheusAlerts(limit = 50): PrometheusAlertRecord[] {
    return this.prometheusAlerts.slice(0, limit);
  }

  shouldCreateK8sAutoIncident(finding: KubernetesFinding): boolean {
    const restricted = new Set(["default", "kube-system", "kube-public", "kube-node-lease", "sentinel-system", "production", "prod", "cluster"]);
    if (restricted.has(finding.namespace) || !this.settings.allowedNamespaces.includes(finding.namespace)) return false;
    const target = finding.service || finding.name;
    const existingOpen = this.list().find((inc) => inc.service === target && inc.status !== "resolved");
    if (existingOpen) {
      const existingSignals = existingOpen.correlatedSignals ?? [];
      if (!existingSignals.includes(finding.signal)) {
        this.update(existingOpen.id, { correlatedSignals: [...existingSignals, finding.signal] });
      }
      return false;
    }
    const lastAlert = this.alertCooldowns.get(target) ?? 0;
    if (Date.now() - lastAlert < autoAlertCooldownMs) return false;
    this.alertCooldowns.set(target, Date.now());
    trimOldestEntries(this.alertCooldowns, maxRetainedIncidents);
    return true;
  }

  serviceNamespace(service: string): string {
    return this.serviceNamespaces.get(service) ?? "demo";
  }

  getSettings(): SentinelSettings {
    return this.settings;
  }

  setRemediationMode(remediationMode: RemediationMode): SentinelSettings {
    this.settings = { ...this.settings, remediationMode, updatedAt: now() };
    this.callbacks.onSettings?.(this.settings);
    return this.settings;
  }

  setKillSwitch(killSwitch: boolean): SentinelSettings {
    this.settings = { ...this.settings, killSwitch, updatedAt: now() };
    this.callbacks.onSettings?.(this.settings);
    return this.settings;
  }

  setAnalyzerUrl(analyzerUrl: string | undefined): SentinelSettings {
    this.settings = { ...this.settings, analyzerUrl, updatedAt: now() };
    this.callbacks.onSettings?.(this.settings);
    return this.settings;
  }

  listRawProbeTargets(): ProbeTarget[] {
    return [...this.probeTargets.values()];
  }

  listProbeTargets(): ProbeTarget[] {
    return [...this.probeTargets.values()].map((t) => ({ ...t, url: maskSecretUrl(t.url) }));
  }

  getRawRenderHookUrl(): { url: string | null; source: "env" | "runtime" | "none" } {
    if (typeof this.runtimeRenderHookUrl === "string" && this.runtimeRenderHookUrl.trim()) {
      return { url: this.runtimeRenderHookUrl.trim(), source: "runtime" };
    }
    const envUrl = (process.env.SENTINEL_RENDER_DEPLOY_HOOK_URL ?? process.env.RENDER_DEPLOY_HOOK_URL ?? "").trim();
    if (envUrl) return { url: envUrl, source: "env" };
    return { url: null, source: "none" };
  }

  setRuntimeRenderHookUrl(url: string | null): RenderHookStatus {
    this.runtimeRenderHookUrl = url && url.trim() ? url.trim() : undefined;
    this.renderHookLastTest = {};
    return this.getRenderHookStatus();
  }

  recordRenderHookResult(result: Partial<RenderHookStatus>): RenderHookStatus {
    this.renderHookLastTest = {
      lastTestAt: result.lastTestAt ?? now(),
      lastStatus: result.lastStatus,
      lastOutcome: result.lastOutcome,
      lastMessage: result.lastMessage ? sanitizeText(maskSecretUrl(result.lastMessage)) : undefined
    };
    return this.getRenderHookStatus();
  }

  getRenderHookStatus(): RenderHookStatus {
    const resolved = this.getRawRenderHookUrl();
    let serviceId: string | null = null;
    if (resolved.url) {
      try {
        const parsed = new URL(resolved.url);
        const match = parsed.pathname.match(/\/deploy\/(srv-[A-Za-z0-9_-]+)/);
        serviceId = match?.[1] ?? null;
      } catch {
        serviceId = null;
      }
    }
    return {
      configured: Boolean(resolved.url),
      serviceId,
      maskedUrl: resolved.url ? maskSecretUrl(resolved.url) : null,
      source: resolved.source,
      ...this.renderHookLastTest
    };
  }

  addProbeTarget(input: { name: string; url: string; namespace: string }): ProbeTarget {
    const existing = [...this.probeTargets.values()].find((t) => t.name === input.name || t.url === input.url);
    const target: ProbeTarget = existing
      ? { ...existing, url: input.url, namespace: input.namespace, enabled: true }
      : { id: `PRB-${randomUUID().slice(0, 8).toUpperCase()}`, name: input.name, url: input.url, namespace: input.namespace, enabled: true };
    this.probeTargets.set(target.id, target);
    trimOldestEntries(this.probeTargets, maxProbeTargets);
    return target;
  }

  updateProbeTargetStatus(id: string, update: { status: number; latencyMs: number; error: string | null }): void {
    const existing = this.probeTargets.get(id);
    if (!existing) return;
    this.probeTargets.set(id, {
      ...existing,
      lastCheckedAt: now(),
      lastStatus: update.status,
      lastLatencyMs: update.latencyMs,
      lastError: update.error
    });
  }

  removeProbeTarget(id: string): boolean {
    return this.probeTargets.delete(id);
  }

  listReports(): PostIncidentReport[] {
    return [...this.reportHistory.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  getReport(incidentId: string): PostIncidentReport | undefined {
    return this.reportHistory.get(incidentId);
  }

  saveReport(report: PostIncidentReport): void {
    this.reportHistory.set(report.incidentId, report);
    trimOldestEntries(this.reportHistory, maxRetainedReports);
    this.callbacks.onReport?.(report);
  }

  canTrackService(service: string): boolean {
    return this.telemetry.has(service) || this.lastSeen.has(service) || this.telemetry.size < maxTrackedServices;
  }

  dashboard(): DashboardSnapshot {
    const incidents = this.list();
    const services = [...this.lastSeen.keys()]
      .map((service) => this.serviceHealth(service))
      .filter((service): service is ServiceHealth => Boolean(service))
      .sort((left, right) => left.name.localeCompare(right.name));
    const resolvedDurations = incidents
      .filter((incident) => incident.status === "resolved")
      .map((incident) => Math.max(0, new Date(incident.updatedAt).getTime() - new Date(incident.createdAt).getTime()));
    const mttrSeconds = resolvedDurations.length
      ? Number((resolvedDurations.reduce((sum, duration) => sum + duration, 0) / resolvedDurations.length / 1000).toFixed(1))
      : 0;
    const mttrMinutes = Number((mttrSeconds / 60).toFixed(1));
    const detectionLatencies = incidents
      .map((inc) => inc.detectionLatencyMs ?? 0)
      .filter((ms) => ms > 0);
    const mttdSeconds = detectionLatencies.length
      ? Number((detectionLatencies.reduce((a, b) => a + b, 0) / detectionLatencies.length / 1000).toFixed(2))
      : 0;
    const finishedIncidents = incidents.filter((i) => i.status === "resolved" || i.status === "blocked");
    const resolvedCount = incidents.filter((i) => i.status === "resolved").length;
    const recoverySuccessRate = finishedIncidents.length
      ? Number(((resolvedCount / finishedIncidents.length) * 100).toFixed(1))
      : 100;

    const extras = this.extraContextProvider?.() ?? {
      simulations: [],
      auditLog: [],
      auditIntegrity: { valid: true, checkedCount: 0 },
      security: {
        authRequired: false,
        executionMode: process.env.EXECUTION_MODE ?? "simulate",
        allowedNamespaces: this.settings.allowedNamespaces,
        rateLimitPerMin: Number(process.env.SENTINEL_RATE_LIMIT_PER_MIN ?? 600),
        corsOrigins: process.env.SENTINEL_CORS_ORIGINS ?? "*"
      }
    };
    const nodes = [...new Set([
      ...DEFAULT_DEPENDENCY_EDGES.flatMap((e) => [e.from, e.to]),
      ...services.map((s) => s.name)
    ])];

    return {
      generatedAt: now(),
      services,
      telemetry: this.telemetryDashboard(),
      incidents,
      reports: this.listReports(),
      settings: this.settings,
      simulations: extras.simulations,
      auditLog: extras.auditLog,
      auditIntegrity: extras.auditIntegrity,
      logs: this.listLogs(60),
      knowledgeBase: this.listKnowledge(),
      dependencyMap: {
        nodes,
        edges: DEFAULT_DEPENDENCY_EDGES
      },
      thresholds: this.getThresholds(),
      probeTargets: this.listProbeTargets(),
      renderHook: this.getRenderHookStatus(),
      kubernetes: this.k8sOverview,
      security: extras.security,
      metricsSummary: {
        totalServices: services.length,
        healthyServices: services.filter((s) => s.health === "healthy").length,
        unhealthyServices: services.filter((s) => s.health !== "healthy").length,
        activeIncidents: incidents.filter((i) => i.status !== "resolved").length,
        criticalIncidents: incidents.filter((i) => i.status !== "resolved" && i.severity === "critical").length,
        mttdSeconds,
        mttrSeconds,
        recoverySuccessRate,
        activeSimulations: extras.simulations.filter((s) => s.active).length
      },
      activeAlerts: incidents.filter((incident) => incident.status !== "resolved").length,
      mttrMinutes,
      tracesAnalyzed: services.reduce((sum, service) => sum + service.requestCount, 0)
    };
  }

  private trim(samples: TelemetrySample[]): TelemetrySample[] {
    const cutoff = Date.now() - telemetryWindowMs;
    const recent = samples.filter((sample) => sample.at >= cutoff);
    return recent.length > telemetryWindowMaxSamples ? recent.slice(-telemetryWindowMaxSamples) : recent;
  }

  private trimHistory(samples: TelemetrySample[]): TelemetrySample[] {
    const cutoff = Date.now() - telemetryHistoryWindowMs;
    const recent = samples.filter((sample) => sample.at >= cutoff);
    return recent.length > telemetryHistoryMaxSamples ? recent.slice(-telemetryHistoryMaxSamples) : recent;
  }

  private telemetryDashboard(): TelemetryDashboard {
    const buckets = new Map<number, TelemetrySample[]>();
    const operations: OperationMetric[] = [];
    for (const [service, samples] of this.telemetryHistory) {
      const history = this.trimHistory(samples);
      this.telemetryHistory.set(service, history);
      if (!history.length) continue;
      for (const sample of history) {
        const bucket = Math.floor(sample.at / telemetryBucketMs) * telemetryBucketMs;
        const entries = buckets.get(bucket) ?? [];
        entries.push(sample);
        buckets.set(bucket, entries);
      }
      operations.push(this.operationMetric(service, history));
    }
    const points: TelemetryPoint[] = [...buckets.entries()]
      .sort(([left], [right]) => left - right)
      .map(([at, samples]) => {
        const latencies = samples.map((sample) => sample.latencyMs).sort((left, right) => left - right);
        const errors = samples.filter((sample) => !sample.success).length;
        return {
          at: new Date(at).toISOString(),
          p50LatencyMs: this.percentile(latencies, 0.5),
          p95LatencyMs: this.percentile(latencies, 0.95),
          p99LatencyMs: this.percentile(latencies, 0.99),
          ratePerSecond: Number((samples.length / (telemetryBucketMs / 1000)).toFixed(2)),
          errorRate: Number(((errors / samples.length) * 100).toFixed(2)),
          apdex: this.apdex(samples)
        };
      });
    return { windowMinutes: Math.round(telemetryHistoryWindowMs / 60_000), points, operations: operations.sort((left, right) => right.calls - left.calls) };
  }

  private operationMetric(name: string, samples: TelemetrySample[]): OperationMetric {
    const latencies = samples.map((sample) => sample.latencyMs).sort((left, right) => left - right);
    const errors = samples.filter((sample) => !sample.success).length;
    return {
      name,
      p50LatencyMs: this.percentile(latencies, 0.5),
      p95LatencyMs: this.percentile(latencies, 0.95),
      p99LatencyMs: this.percentile(latencies, 0.99),
      calls: samples.length,
      errorRate: Number(((errors / samples.length) * 100).toFixed(2))
    };
  }

  private percentile(values: number[], quantile: number): number {
    if (!values.length) return 0;
    return Math.round(values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * quantile) - 1))] ?? 0);
  }

  private apdex(samples: TelemetrySample[]): number {
    if (!samples.length) return 0;
    const toleratingLimit = apdexTargetMs * 4;
    const satisfied = samples.filter((sample) => sample.success && sample.latencyMs <= apdexTargetMs).length;
    const tolerating = samples.filter((sample) => sample.success && sample.latencyMs > apdexTargetMs && sample.latencyMs <= toleratingLimit).length;
    return Number(((satisfied + tolerating / 2) / samples.length).toFixed(2));
  }
}

export const makeTimelineEvent = timeline;
