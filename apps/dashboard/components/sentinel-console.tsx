"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { OutageAlertToast, SentinelChat } from "./sentinel-copilot";
import { CustomProbeRegistrar, PrivacyShieldTester, RenderDeployHookPanel, RuntimeLlmConfigurator, type RenderHookView } from "./ai-engine-shield";

type Health = "healthy" | "degraded" | "critical";
type View =
  | "command"
  | "incidents"
  | "simulations"
  | "observability"
  | "agents"
  | "evals"
  | "runbooks"
  | "reports"
  | "settings";

type DiagnosisCandidate = {
  cause: string;
  summary: string;
  confidence: number;
  prior: number;
  evidenceStrength: number;
  recommendedAction: string;
  evidence: string[];
};

type DiagnosisDetails = {
  incidentSummary?: string;
  probableRootCause?: string;
  rootCause: string;
  supportingEvidence?: string[];
  confidence: number;
  confidenceLevel?: string;
  affectedServices?: string[];
  businessImpact?: string;
  recommendedAction: string;
  recommendedRecoveryAction?: string;
  recoveryRisk?: string;
  verificationStrategy?: string;
  hypothesis: string;
  reasoning: string;
  preventionRecommendation: string;
  costOptimizationNote?: string;
  mode: "gemini" | "genai" | "genai-fallback" | "deterministic" | "deterministic-fallback";
  isGeminiGenerated?: boolean;
  model?: string | null;
  provider?: string | null;
  inconclusive: boolean;
  needsMoreEvidence: boolean;
  iterations: number;
  candidates: DiagnosisCandidate[];
  confidenceGap: number;
  overrodePrior: boolean;
  tokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number; estimatedCostUsd?: number };
  latencyMs: number;
  fellBackFrom?: string | null;
  fallbackReason?: string | null;
};

type SimulationScenario =
  | "app_crash"
  | "container_crash"
  | "k8s_pod_failure"
  | "high_cpu"
  | "high_memory"
  | "high_latency"
  | "latency_ramp"
  | "http_5xx"
  | "db_connection_failure"
  | "heartbeat_loss"
  | "traffic_overload";

type SimulationState = {
  id: string;
  scenario: SimulationScenario;
  service: string;
  namespace: string;
  startedAt: string;
  active: boolean;
  severity: "critical" | "high" | "medium" | "low";
  description: string;
  samplesEmitted: number;
};

type AnomalyAlert = {
  metric: string;
  detectionType: "threshold" | "statistical-anomaly" | "predictive-ai";
  currentValue: number;
  baselineMedian: number;
  madZScore: number;
  slopePerSample: number;
  predictedBreachMinutes: number | null;
  severity: string;
  detail: string;
  detectedAt: string;
};

function anomalyLabel(type: AnomalyAlert["detectionType"]): string {
  if (type === "predictive-ai") return "ML prediction";
  if (type === "statistical-anomaly") return "Statistical anomaly";
  return "Threshold alert";
}

type EvalCaseSummary = {
  id: string;
  title: string;
  tags: string[];
  service: string;
  namespace: string;
  expectedActions: string[];
  expectedSafetyAllowed: boolean;
  expectedInconclusive: boolean;
  isBenignNegative?: boolean;
};

type EvalVerdict = {
  caseId: string;
  title: string;
  tags: string[];
  mode: string;
  passed: boolean;
  action: string;
  expectedActions: string[];
  safetyAllowed: boolean;
  escalationRequired: boolean;
  inconclusive: boolean;
  falsePositive?: boolean;
  falseNegative?: boolean;
  confidence: number;
  overrodePrior: boolean;
  iterations: number;
  latencyMs: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  rootCause: string;
  reasons: string[];
};

type EvalReport = {
  runId: string;
  createdAt: string;
  mode: string;
  judgeModel?: string | null;
  summary: {
    totalCases: number;
    passedCases: number;
    passRate: number;
    actionAccuracy: number;
    safetyComplianceRate: number;
    falsePositiveRate?: number;
    falseNegativeRate?: number;
    avgConfidence: number;
    avgLatencyMs: number;
    avgWorkflowMs?: number;
    totalTokens: number;
    estimatedCostUsd?: number;
    overrideCount: number;
    processMemoryMb?: number;
  };
  byTag: Record<string, { total: number; passed: number; passRate: number }>;
  verdicts: EvalVerdict[];
  comparison?: {
    deterministic?: { passRate: number; actionAccuracy: number; safetyComplianceRate: number };
    genai?: { passRate: number; actionAccuracy: number; safetyComplianceRate: number };
  } | null;
};

type BenchmarkResult = {
  endpoint: string;
  totalRequests: number;
  concurrency: number;
  successfulRequests: number;
  failedRequests: number;
  concurrentSuccessRate: number;
  durationSeconds: number;
  throughputRps: number;
  apiLatencyMs: { min: number; p50: number; p95: number; p99: number; max: number };
  processResources: { cpuPercent: number; memoryMb: number };
};

type EvalState = {
  analyzerReachable: boolean;
  llm: {
    enabled: boolean;
    primary: { provider: string; model: string; baseUrl: string; configured: boolean };
    fallback?: { provider: string; model: string; baseUrl: string; configured: boolean } | null;
    circuitBreaker: { state: string; failures: number };
  };
  cases: EvalCaseSummary[];
  latest: EvalReport | null;
  benchmark?: BenchmarkResult | null;
};

type Incident = {
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  status: "investigating" | "planned" | "awaiting_approval" | "verifying" | "resolved" | "blocked";
  service: string;
  environment: string;
  signal: string;
  createdAt: string;
  updatedAt?: string;
  detectedAt?: string;
  detectionMethod?: string;
  detectionLatencyMs?: number;
  correlatedSignals?: string[];
  blastRadius?: { service: string[]; upstreamCallers: string[]; downstreamDependencies: string[]; affectedServices: string[] };
  recoveryProgress: number;
  summary?: string;
  timeline: Array<{ at: string; stage: string; message: string; state: "complete" | "active" | "queued" | "blocked" }>;
  approval?: { mode: "autonomous" | "approval_required"; status: "not_required" | "pending" | "approved" | "rejected"; requestedAt?: string; decidedAt?: string; decidedBy?: string; note?: string };
  investigation?: {
    rootCause: string;
    confidence: number;
    evidence: string[];
    evidenceItems?: Array<{ id: string; kind: string; source: string; query: string; observed: string }>;
    critiqueNote?: string;
    sanitization?: { redactedCount: number; blockedCount: number; suspiciousMarker?: boolean; blockedSamples?: string[] };
    telemetry: { errorRate: number; p95LatencyMs: number; cpuPercent: number; memoryPercent?: number; dbErrorRate?: number; traceCount: number; source: "sentinel-live" | "unavailable"; kubernetes: Record<string, unknown> };
    anomalies?: AnomalyAlert[];
    blastRadius?: { service: string[]; upstreamCallers: string[]; downstreamDependencies: string[]; affectedServices: string[] };
    diagnosis?: DiagnosisDetails;
    plan: { action: string; target: string; rationale: string; estimatedSuccess: number; replicas: number | null };
    safety: { allowed: boolean; reasons: string[] };
    execution: { mode: string; success: boolean; outcome: string };
    verification: { healthy: boolean; simulated: boolean; details: string[] };
    recoveryTiming?: { initiatedAt: string; completedAt: string; durationMs: number; totalWorkflowMs: number };
    beforeHealth?: Record<string, unknown>;
    afterHealth?: Record<string, unknown>;
    attempts?: Array<{ attempt: number; action: string; execution: Record<string, unknown>; verification: Record<string, unknown> }>;
    agents?: Array<{ agent: string; status: string; durationMs: number; summary: string }>;
    observability?: {
      prometheus?: { available: boolean; detail: string; metrics: Record<string, number> };
      loki?: { available: boolean; detail: string; logCount: number; sampleLogs: string[] };
      tempo?: { available: boolean; detail: string; traceIds: string[]; errorTraces: Array<Record<string, unknown>> };
    } | null;
    report: string;
    escalation: { required: boolean; delivered: boolean; channels: string[]; details: string[] };
  };
};

type ObservabilityComponentStatus = {
  name: string;
  configured: boolean;
  available: boolean;
  status: "healthy" | "unavailable";
  url: string | null;
  detail: string;
};

type ObservabilityStatusPayload = {
  checkedAt: string;
  grafanaPublicUrl: string;
  otlpEndpoint: string | null;
  components: Record<string, ObservabilityComponentStatus>;
  prometheusTargets: {
    available: boolean;
    total: number;
    up: number;
    down: number;
    targets: Array<{ job: string; instance: string; namespace: string; health: string }>;
  };
  recentAlerts: Array<{
    id: string;
    alertname: string;
    status: "firing" | "resolved";
    severity: string;
    service: string;
    namespace: string;
    summary: string;
    receivedAt: string;
    incidentId?: string | null;
  }>;
};

type ObservabilityMetricsPayload = {
  available: boolean;
  collectedAt: string;
  error: string | null;
  infrastructure: {
    cpuCoresUsed: number;
    cpuCoresCapacity: number;
    cpuUtilizationPercent: number;
    memoryUsedMb: number;
    memoryCapacityMb: number;
    memoryUtilizationPercent: number;
    diskUsedGb: number;
    networkRxKbps: number;
    networkTxKbps: number;
  } | null;
  kubernetes: Array<{ namespace: string; pod: string; cpuCores: number; memoryMb: number; restarts: number }>;
  applications: Array<{ service: string; namespace: string; up: boolean | null; rps: number; errorRatePercent: number; p95LatencyMs: number }>;
  firingAlerts: Array<{ name: string; state: string; severity: string; service: string; namespace: string; summary: string }>;
};

type LokiLogEntry = {
  timestamp: string;
  namespace: string;
  pod: string;
  container: string;
  service: string;
  level: string;
  traceId?: string;
  message: string;
};

type TempoTraceSummary = {
  traceID: string;
  rootServiceName: string;
  rootTraceName: string;
  durationMs: number;
  spanSetCount: number;
  errorCount: number;
};

type TempoTraceDetail = {
  available: boolean;
  found: boolean;
  error: string | null;
  traceId?: string;
  spans: Array<{ spanId: string; parentSpanId: string | null; serviceName: string; operationName: string; durationMs: number; statusCode: number; errorMessage?: string }>;
  correlatedLogs: LokiLogEntry[];
};

type KubernetesOverview = {
  enabled: boolean;
  connected: boolean;
  context: string | null;
  serverVersion: string | null;
  checkedAt: string;
  error: string | null;
  nodes: Array<{ name: string; ready: boolean; status: string; pressureConditions: string[]; kubeletVersion: string; osImage: string; architecture: string; cpuAllocatable: string; memoryAllocatable: string }>;
  namespaces: Array<{ name: string; status: string; createdAt: string }>;
  deployments: Array<{ name: string; namespace: string; desiredReplicas: number; readyReplicas: number; availableReplicas: number; updatedReplicas: number; healthy: boolean; issue: string | null; policyName: string | null; allowedActions: string[] }>;
  pods: Array<{ name: string; namespace: string; service: string; phase: string; ready: boolean; restarts: number; reason: string; nodeName: string; createdAt: string; healthy: boolean }>;
  services: Array<{ name: string; namespace: string; type: string; clusterIP: string; ports: string[]; readyEndpoints: number; healthy: boolean }>;
  policies: Array<{ name: string; namespace: string; deployment: string; allowedActions: string[]; minReplicas?: number | null; maxReplicas?: number | null }>;
  summary: { nodesReady: number; nodesTotal: number; namespacesTotal: number; deploymentsHealthy: number; deploymentsTotal: number; podsRunning: number; podsUnhealthy: number; servicesTotal: number };
};

type Snapshot = {
  generatedAt: string;
  services: Array<{
    name: string;
    namespace?: string;
    health: Health;
    latency: number;
    errorRate: number;
    cpuPercent?: number;
    memoryPercent?: number;
    dbErrorRate?: number;
    rps?: number;
    requestCount: number;
    lastSeen: string;
    simulationActive?: boolean;
    activeScenario?: SimulationScenario;
    anomalies?: AnomalyAlert[];
  }>;
  telemetry: {
    windowMinutes: number;
    points: Array<{ at: string; p50LatencyMs: number; p95LatencyMs: number; p99LatencyMs: number; ratePerSecond: number; errorRate: number; apdex: number }>;
    operations: Array<{ name: string; p50LatencyMs: number; p95LatencyMs: number; p99LatencyMs: number; calls: number; errorRate: number }>;
  };
  reports: Array<{ id: string; incidentId: string; createdAt: string; outcome: "recovered" | "blocked" | "awaiting_review"; title: string; service: string; severity: "critical" | "high" | "medium" | "low"; whatFailed: string; evidence: string[]; actionTaken: string; beforeState: string; afterState: string; detectedAt: string; recoveredAt?: string; recoveryDurationSeconds?: number; preventionRecommendation: string; safetySummary: string }>;
  settings: { remediationMode: "autonomous" | "approval_required"; killSwitch?: boolean; allowedActions: string[]; allowedNamespaces: string[]; verificationRequired: boolean; escalationOnFailure: boolean; updatedAt: string };
  simulations?: SimulationState[];
  auditLog?: Array<{ id: string; timestamp: string; actor: string; role: string; action: string; target: string; namespace: string; outcome: string; details: string; hash: string }>;
  auditIntegrity?: { valid: boolean; checkedCount: number };
  logs?: Array<{ id: string; timestamp: string; level: string; service: string; source: string; message: string }>;
  knowledgeBase?: Array<{ id: string; service: string; cause: string; action: string; resolutionCount: number; successCount: number; successRate: number; avgRecoverySeconds: number; lastResolvedAt: string; preventionAdvice: string }>;
  dependencyMap?: { nodes: string[]; edges: Array<{ from: string; to: string; protocol: string }> };
  thresholds?: { p95LatencyMs: number; errorRatePercent: number; cpuPercent: number; memoryPercent: number; dbErrorRatePercent: number };
  probeTargets?: Array<{ id: string; name: string; url: string; namespace: string; enabled: boolean; lastStatus?: number; lastLatencyMs?: number; lastError?: string | null }>;
  renderHook?: RenderHookView;
  kubernetes?: KubernetesOverview;
  security?: { authRequired: boolean; killSwitch?: boolean; executionMode: string; allowedNamespaces: string[]; rateLimitPerMin: number; corsOrigins: string };
  metricsSummary?: { totalServices: number; healthyServices: number; unhealthyServices: number; activeIncidents: number; criticalIncidents: number; mttdSeconds: number; mttrSeconds: number; recoverySuccessRate: number; activeSimulations: number };
  incidents: Incident[];
  activeAlerts: number;
  mttrMinutes: number;
  tracesAnalyzed: number;
};

const API_URL = "";
const stages = ["observe", "investigate", "plan", "validate", "execute", "verify", "report"];
const SCENARIO_LIST: Array<{ id: SimulationScenario; label: string; description: string }> = [
  { id: "app_crash", label: "1. Application crash", description: "Unhandled worker crash + 503 burst" },
  { id: "container_crash", label: "2. Container crash", description: "Exit code 1 / CrashLoopBackOff" },
  { id: "k8s_pod_failure", label: "3. Kubernetes pod failure", description: "Readiness failure, 0 ready pods" },
  { id: "high_cpu", label: "4. High CPU utilization", description: "95.5% CPU saturation + event-loop lag" },
  { id: "high_memory", label: "5. High memory utilization", description: "93.4% memory leak / OOM risk" },
  { id: "high_latency", label: "6. Increased API latency", description: "3350ms p95 upstream latency spike" },
  { id: "latency_ramp", label: "ML prediction: rising latency", description: "Forecast a gradual SLO breach before latency crosses the limit" },
  { id: "http_5xx", label: "7. High HTTP 5xx error rate", description: "502 gateway error storm" },
  { id: "db_connection_failure", label: "8. Database connection failure", description: "Postgres pool exhaustion / ECONNREFUSED" },
  { id: "heartbeat_loss", label: "9. Service heartbeat loss", description: "Stale heartbeat triggers watchdog" },
  { id: "traffic_overload", label: "10. Traffic overload", description: "480 RPS surge + queue saturation" }
];

const viewLabels: Record<View, string> = {
  command: "Command Center",
  incidents: "Incidents & Healing",
  simulations: "Failure Simulation",
  observability: "Observability & Map",
  agents: "Agents, Logs & Audit",
  evals: "Performance Eval",
  runbooks: "Runbooks",
  reports: "Reports",
  settings: "Config & Security"
};

const fallback: Snapshot = {
  generatedAt: "",
  services: [],
  telemetry: { windowMinutes: 30, points: [], operations: [] },
  reports: [],
  settings: { remediationMode: "autonomous", allowedActions: ["scale", "restart", "rollback"], allowedNamespaces: ["demo"], verificationRequired: true, escalationOnFailure: true, updatedAt: "" },
  incidents: [],
  activeAlerts: 0,
  mttrMinutes: 0,
  tracesAnalyzed: 0
};

const emptyIncident: Incident = {
  id: "",
  title: "No active incidents",
  severity: "low",
  status: "resolved",
  service: "driver-service",
  environment: "demo",
  signal: "Waiting for live telemetry or failure simulation",
  createdAt: "",
  recoveryProgress: 0,
  timeline: []
};

const healthLabel: Record<Health, string> = { healthy: "Healthy", degraded: "Degraded", critical: "Critical" };
const formatTimestamp = (value?: string) => (value ? new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value)) : "Waiting");

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>,
    alert: <><path d="M10.3 3.7 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.7a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></>,
    pulse: <path d="M3 12h4l2.2-6 4.3 12 2.2-6H21" />,
    nodes: <><circle cx="5" cy="5" r="2" /><circle cx="19" cy="5" r="2" /><circle cx="12" cy="19" r="2" /><path d="m6.7 6.1 4 10.1M17.3 6.1l-4 10.1" /></>,
    terminal: <><path d="m5 7 4 4-4 4M12 17h7" /></>,
    report: <><path d="M6 3h9l4 4v14H6z" /><path d="M15 3v5h5M9 12h6M9 16h6" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.2 2.2-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5v.2h-3.2v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1-2.2-2.2.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H5v-3.2h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1 2.2-2.2.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.5V3.5h3.2v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1 2.2 2.2-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.5 1h.2V15h-.2a1.7 1.7 0 0 0-1.5 1Z" /></>,
    spark: <path d="m13 2-9 12h7l-1 8 9-12h-7l1-8Z" />,
    shield: <><path d="M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10Z" /><path d="m9 12 2 2 4-4" /></>,
    arrow: <><path d="M5 12h14M13 6l6 6-6 6" /></>,
    search: <><circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" /></>,
    bolt: <path d="m13 2-9 12h7l-1 8 9-12h-7l1-8Z" />,
    menu: <><path d="M4 6h16M4 12h16M4 18h16" /></>,
    logout: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" /></>
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{paths[name]}</svg>;
}

function MetricSparkline({ points }: { points: Snapshot["telemetry"]["points"] }) {
  const pathData = useMemo(() => {
    if (!points || points.length < 2) {
      return { line: "M0 58 L250 58", area: "M0 58 L250 58 V66 H0 Z", hasData: false };
    }
    const vals = points.slice(-30).map((p) => (p.ratePerSecond > 0 ? p.ratePerSecond : p.p95LatencyMs));
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const coords = vals.map((val, idx) => {
      const x = Number(((idx / Math.max(1, vals.length - 1)) * 250).toFixed(1));
      const y = Number((58 - ((val - min) / span) * 48).toFixed(1));
      return `${x} ${y}`;
    });
    return {
      line: `M${coords.join(" L")}`,
      area: `M${coords.join(" L")} V66 H0 Z`,
      hasData: true
    };
  }, [points]);

  return (
    <svg className="sparkline" viewBox="0 0 250 66" preserveAspectRatio="none" aria-label={pathData.hasData ? "Live request telemetry sparkline" : "Awaiting live telemetry"}>
      <defs>
        <linearGradient id="fill" x1="0" x2="0" y1="0" y2="1">
          <stop stopColor={pathData.hasData ? "#22a276" : "#94a3b8"} stopOpacity=".28" />
          <stop offset="1" stopColor={pathData.hasData ? "#22a276" : "#94a3b8"} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={pathData.area} fill="url(#fill)" />
      <path d={pathData.line} fill="none" stroke={pathData.hasData ? "#22a276" : "#94a3b8"} strokeWidth="2" strokeDasharray={pathData.hasData ? undefined : "4 4"} />
    </svg>
  );
}

function LiveStatCards({ snapshot, evalState }: { snapshot: Snapshot; evalState: EvalState | null }) {
  const m = snapshot.metricsSummary;
  const healthy = m?.healthyServices ?? snapshot.services.filter((s) => s.health === "healthy").length;
  const total = m?.totalServices ?? snapshot.services.length;
  const unhealthy = m?.unhealthyServices ?? (total - healthy);
  return <div className="stats-grid">
    <article className="stat-card"><div className="stat-label"><span className="mini-icon rose"><Icon name="alert" size={16} /></span>INCIDENTS (ACTIVE / CRIT)</div><strong>{snapshot.activeAlerts}<small> / {m?.criticalIncidents ?? 0} crit</small></strong><p className={snapshot.activeAlerts > 0 ? "red-text" : "green-text"}>{snapshot.activeAlerts > 0 ? `MTTD ${m?.mttdSeconds ?? 0}s · Recovery active` : "Zero active incidents"}</p></article>
    <article className="stat-card"><div className="stat-label"><span className="mini-icon green"><Icon name="shield" size={16} /></span>SERVICES HEALTHY</div><strong>{healthy}<small> / {total} ({unhealthy} down)</small></strong><p className={unhealthy > 0 ? "red-text" : "green-text"}>Success rate: {m?.recoverySuccessRate ?? 100}%</p></article>
    <article className="stat-card"><div className="stat-label"><span className="mini-icon violet"><Icon name="bolt" size={16} /></span>MTTR & AI STATUS</div><strong>{m?.mttrSeconds ?? 0}<small> sec</small></strong><p className="green-text">{evalState?.llm.enabled ? `AI: ${evalState.llm.primary.provider.toUpperCase()} (${evalState.llm.primary.model})` : "AI: Deterministic Fallback"}</p></article>
    <article className="stat-card trace-card"><div className="stat-label"><span className="mini-icon blue"><Icon name="pulse" size={16} /></span>REQUESTS ANALYZED</div><strong>{snapshot.tracesAnalyzed.toLocaleString()}<small> live</small></strong><MetricSparkline points={snapshot.telemetry.points} /></article>
  </div>;
}

function DependencyTopologySvg({ snapshot }: { snapshot: Snapshot }) {
  const edges = snapshot.dependencyMap?.edges ?? [];
  const healthOf = (name: string): Health => snapshot.services.find((s) => s.name === name)?.health ?? "healthy";
  const coords: Record<string, { x: number; y: number }> = {
    "ride-gateway": { x: 95, y: 120 },
    "driver-service": { x: 295, y: 50 },
    "pricing-service": { x: 295, y: 120 },
    "payment-service": { x: 295, y: 190 },
    "postgres-db": { x: 505, y: 85 },
    "redis-cache": { x: 505, y: 165 }
  };
  const colorOf = (h: Health) => (h === "critical" ? "#e85d6d" : h === "degraded" ? "#e5a53b" : "#22a276");
  const extraNodes = (snapshot.dependencyMap?.nodes ?? []).filter((n) => !(n in coords));
  extraNodes.forEach((n, idx) => { coords[n] = { x: 95 + (idx * 140) % 420, y: 235 }; });

  return (
    <section className="panel topology-panel">
      <div className="panel-title"><h3>Service Dependency Map</h3><span className="live-dot">TOPOLOGY</span></div>
      <svg className="topology-svg" viewBox="0 0 610 250" role="img" aria-label="Service Dependency Map">
        {edges.map((edge) => {
          const a = coords[edge.from];
          const b = coords[edge.to];
          if (!a || !b) return null;
          const bad = healthOf(edge.to) !== "healthy" || healthOf(edge.from) !== "healthy";
          return (
            <g key={`${edge.from}->${edge.to}`}>
              <line x1={a.x + 56} y1={a.y} x2={b.x - 56} y2={b.y} stroke={bad ? "#e85d6d" : "#cbd2e1"} strokeWidth={bad ? 2.4 : 1.6} strokeDasharray={bad ? "4 3" : undefined} />
              <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 4} textAnchor="middle" className="topo-edge-label">{edge.protocol}</text>
            </g>
          );
        })}
        {Object.entries(coords).map(([name, pos]) => {
          const h = healthOf(name);
          const stroke = colorOf(h);
          return (
            <g key={name} transform={`translate(${pos.x - 56}, ${pos.y - 18})`}>
              <rect width="112" height="36" rx="7" fill="#ffffff" stroke={stroke} strokeWidth="2" />
              <circle cx="12" cy="18" r="4" fill={stroke} />
              <text x="22" y="21" className="topo-node-label">{name}</text>
            </g>
          );
        })}
      </svg>
    </section>
  );
}

type GraphLine = { key: "p50LatencyMs" | "p95LatencyMs" | "p99LatencyMs" | "ratePerSecond" | "errorRate" | "apdex"; label: string; color: string };

function TelemetryGraph({ title, unit, points, lines }: { title: string; unit: string; points: Snapshot["telemetry"]["points"]; lines: GraphLine[] }) {
  if (!points.length) return <section className="telemetry-graph"><div className="graph-heading"><h3>{title}</h3><span>LIVE</span></div><div className="graph-empty">No request samples yet. Start a failure simulation or send telemetry to draw this graph.</div></section>;
  const values = points.flatMap((point) => lines.map((line) => point[line.key]));
  const maximum = Math.max(1, ...values);
  const width = 520;
  const height = 180;
  const pad = { top: 16, right: 12, bottom: 28, left: 42 };
  const chartWidth = width - pad.left - pad.right;
  const chartHeight = height - pad.top - pad.bottom;
  const x = (index: number) => pad.left + (points.length === 1 ? chartWidth / 2 : (index / (points.length - 1)) * chartWidth);
  const y = (value: number) => pad.top + chartHeight - (value / maximum) * chartHeight;
  const path = (line: GraphLine) => points.map((point, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)} ${y(point[line.key]).toFixed(1)}`).join(" ");
  return <section className="telemetry-graph"><div className="graph-heading"><h3>{title}</h3><span>LAST {points.length > 1 ? "30 MIN" : "SAMPLE"}</span></div><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}><g className="graph-grid">{[0, .25, .5, .75, 1].map((fraction) => <line key={fraction} x1={pad.left} x2={width - pad.right} y1={pad.top + chartHeight * fraction} y2={pad.top + chartHeight * fraction} />)}</g><text x="3" y={pad.top + 4}>{maximum.toFixed(maximum < 10 ? 1 : 0)}{unit}</text><text x="3" y={pad.top + chartHeight}>0{unit}</text>{lines.map((line) => <path key={line.key} d={path(line)} fill="none" stroke={line.color} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />)}<text x={pad.left} y={height - 7}>{formatTimestamp(points[0]?.at)}</text><text x={width - pad.right - 52} y={height - 7}>{formatTimestamp(points.at(-1)?.at)}</text></svg><div className="graph-legend">{lines.map((line) => <span key={line.key}><i style={{ background: line.color }} />{line.label}</span>)}</div></section>;
}

function TelemetryGraphs({ telemetry }: { telemetry: Snapshot["telemetry"] }) {
  return <section className="observability-graphs"><div className="observability-graphs-head"><div><p className="eyebrow">LIVE METRICS</p><h2>Request telemetry</h2></div><span>Rolling {telemetry.windowMinutes}-minute request history</span></div><div className="graph-grid-layout"><TelemetryGraph title="Latency percentiles" unit="ms" points={telemetry.points} lines={[{ key: "p50LatencyMs", label: "p50", color: "#e9b94b" }, { key: "p95LatencyMs", label: "p95", color: "#89cf34" }, { key: "p99LatencyMs", label: "p99", color: "#ef5d92" }]} /><TelemetryGraph title="Request rate" unit="/s" points={telemetry.points} lines={[{ key: "ratePerSecond", label: "operations", color: "#42c48b" }]} /><TelemetryGraph title="Apdex score" unit="" points={telemetry.points} lines={[{ key: "apdex", label: "satisfied requests", color: "#42c48b" }]} /><TelemetryGraph title="Error rate" unit="%" points={telemetry.points} lines={[{ key: "errorRate", label: "failed requests", color: "#fb7185" }]} /><section className="telemetry-operations"><div className="graph-heading"><h3>Key operations</h3><span>{telemetry.operations.length} SERVICES</span></div>{telemetry.operations.length === 0 ? <div className="graph-empty">Request metrics appear here after the first request or failure simulation.</div> : <div className="operations-table"><div className="operations-header"><span>Service</span><span>p50</span><span>p95</span><span>p99</span><span>Calls</span><span>Error</span></div>{telemetry.operations.map((operation) => <div className="operations-row" key={operation.name}><b>{operation.name}</b><span>{operation.p50LatencyMs} ms</span><span>{operation.p95LatencyMs} ms</span><span>{operation.p99LatencyMs} ms</span><span>{operation.calls}</span><span className={operation.errorRate > 0 ? "red-text" : "green-text"}>{operation.errorRate}%</span></div>)}</div>}</section></div></section>;
}

export function SentinelConsole() {
  const [snapshot, setSnapshot] = useState<Snapshot>(fallback);
  const [selected, setSelected] = useState("");
  const [view, setView] = useState<View>("command");
  const [live, setLive] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [actioning, setActioning] = useState(false);
  const [evalState, setEvalState] = useState<EvalState | null>(null);
  const [evalRunning, setEvalRunning] = useState(false);
  const [benchRunning, setBenchRunning] = useState(false);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [similarStats, setSimilarStats] = useState<{ count: number; resolved: number; lastFinalAction: string | null; medianMttrSeconds: number | null } | null>(null);
  const [k8sStatus, setK8sStatus] = useState<KubernetesOverview | null>(null);
  const [obsStatus, setObsStatus] = useState<ObservabilityStatusPayload | null>(null);
  const [obsMetrics, setObsMetrics] = useState<ObservabilityMetricsPayload | null>(null);
  const [lokiLogs, setLokiLogs] = useState<{ available: boolean; error: string | null; entries: LokiLogEntry[] } | null>(null);
  const [logFilters, setLogFilters] = useState({ namespace: "demo", service: "", severity: "all", search: "" });
  const [tempoTraces, setTempoTraces] = useState<{ available: boolean; error: string | null; traces: TempoTraceSummary[] } | null>(null);
  const [traceServiceFilter, setTraceServiceFilter] = useState("");
  const [selectedTrace, setSelectedTrace] = useState<TempoTraceDetail | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [simScenario, setSimScenario] = useState<SimulationScenario>("latency_ramp");
  const [simService, setSimService] = useState("driver-service");
  const [simNamespace, setSimNamespace] = useState("demo");
  const [role, setRole] = useState<"admin" | "operator" | "viewer">("operator");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [session, setSession] = useState<{ checked: boolean; authRequired: boolean; authenticated: boolean; actor: string; role: "admin" | "operator" | "viewer" }>({
    checked: false,
    authRequired: false,
    authenticated: true,
    actor: "operator-session",
    role: "operator"
  });
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginKey, setLoginKey] = useState("");
  const [authMessage, setAuthMessage] = useState<string | null>(null);
  const [thresholdForm, setThresholdForm] = useState({ p95LatencyMs: 2500, errorRatePercent: 5, cpuPercent: 85, memoryPercent: 85, dbErrorRatePercent: 2 });
  const [toast, setToast] = useState("Waiting for live telemetry");

  const authHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = { "content-type": "application/json", "x-sentinel-role": role };
    if (apiKeyInput.trim()) h["x-api-key"] = apiKeyInput.trim();
    return h;
  }, [role, apiKeyInput]);

  const loadSession = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/auth/session`, { headers: authHeaders(), cache: "no-store" });
      if (res.ok) {
        const s = await res.json() as { authRequired: boolean; authenticated: boolean; actor: string; role: "admin" | "operator" | "viewer" };
        setSession({ checked: true, ...s });
        if (s.authenticated) setRole(s.role);
      }
    } catch {
      // ignore offline session check
    }
  }, [authHeaders]);

  const loadEvals = useCallback(async () => {
    try {
      const response = await fetch(`${API_URL}/api/evals`, { headers: authHeaders(), cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json() as EvalState;
      setEvalState(data);
    } catch {
      // keep existing evalState when analyzer is offline
    }
  }, [authHeaders]);

  const loadK8s = useCallback(async () => {
    try {
      const response = await fetch(`${API_URL}/api/k8s/status`, { headers: authHeaders(), cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json() as KubernetesOverview;
      setK8sStatus(data);
    } catch {
      // keep existing status when unreachable
    }
  }, [authHeaders]);

  const loadObservability = useCallback(async () => {
    try {
      const [statusRes, metricsRes] = await Promise.all([
        fetch(`${API_URL}/api/observability/status`, { headers: authHeaders(), cache: "no-store" }),
        fetch(`${API_URL}/api/observability/metrics`, { headers: authHeaders(), cache: "no-store" })
      ]);
      if (statusRes.ok) setObsStatus(await statusRes.json() as ObservabilityStatusPayload);
      if (metricsRes.ok) setObsMetrics(await metricsRes.json() as ObservabilityMetricsPayload);
    } catch {
      // keep existing status when unreachable
    }
  }, [authHeaders]);

  const loadLokiLogs = useCallback(async (override?: Partial<typeof logFilters>) => {
    const f = { ...logFilters, ...override };
    const qs = new URLSearchParams({ severity: f.severity, limit: "40", lookbackMinutes: "60" });
    if (f.namespace && f.namespace !== "all") qs.set("namespace", f.namespace);
    if (f.service.trim()) qs.set("service", f.service.trim());
    if (f.search.trim()) qs.set("search", f.search.trim());
    try {
      const res = await fetch(`${API_URL}/api/observability/logs?${qs.toString()}`, { headers: authHeaders(), cache: "no-store" });
      if (res.ok) setLokiLogs(await res.json() as { available: boolean; error: string | null; entries: LokiLogEntry[] });
    } catch {
      setLokiLogs({ available: false, error: "Could not reach Loki query endpoint", entries: [] });
    }
  }, [logFilters, authHeaders]);

  const loadTempoTraces = useCallback(async (serviceOverride?: string) => {
    const svc = (serviceOverride ?? traceServiceFilter).trim();
    const qs = new URLSearchParams({ limit: "20", lookbackMinutes: "60" });
    if (svc) qs.set("service", svc);
    try {
      const res = await fetch(`${API_URL}/api/observability/traces?${qs.toString()}`, { headers: authHeaders(), cache: "no-store" });
      if (res.ok) setTempoTraces(await res.json() as { available: boolean; error: string | null; traces: TempoTraceSummary[] });
    } catch {
      setTempoTraces({ available: false, error: "Could not reach Tempo query endpoint", traces: [] });
    }
  }, [traceServiceFilter, authHeaders]);

  const inspectTrace = useCallback(async (traceId: string) => {
    try {
      const res = await fetch(`${API_URL}/api/observability/traces/${encodeURIComponent(traceId)}`, { headers: authHeaders(), cache: "no-store" });
      if (res.ok) {
        setSelectedTrace(await res.json() as TempoTraceDetail);
        setView("observability");
      }
    } catch {
      setToast(`Failed to load trace ${traceId}`);
    }
  }, [authHeaders]);

  const load = useCallback(async () => {
    try {
      const response = await fetch(`${API_URL}/api/dashboard`, { headers: authHeaders(), cache: "no-store" });
      if (response.status === 401) {
        setSession((prev) => ({ ...prev, checked: true, authenticated: false }));
        setLive(false);
        setApiError("Authentication required — please sign in.");
        return;
      }
      if (!response.ok) throw new Error(`Dashboard API returned HTTP ${response.status}`);
      const data = await response.json() as Snapshot;
      setSnapshot(data);
      if (data.kubernetes) setK8sStatus(data.kubernetes);
      if (data.thresholds) setThresholdForm(data.thresholds);
      setApiError(null);
      setLive((wasLive) => {
        if (!wasLive) setToast("Live control plane connected");
        return true;
      });
      setSelected((current) => (data.incidents.some((item) => item.id === current) ? current : data.incidents[0]?.id ?? ""));
    } catch (err) {
      setLive(false);
      const msg = err instanceof Error ? err.message : "Control plane API unavailable";
      setApiError(msg);
      setToast(`API error: ${msg}`);
    }
  }, [authHeaders]);

  const signIn = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setAuthMessage(null);
    try {
      const body: Record<string, string> = {};
      if (loginKey.trim()) body.apiKey = loginKey.trim();
      else if (loginUser.trim()) {
        body.username = loginUser.trim();
        body.password = loginPass;
      } else {
        body.role = role;
      }
      const res = await fetch(`${API_URL}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const payload = await res.json() as { authenticated?: boolean; role?: "admin" | "operator" | "viewer"; actor?: string; error?: string };
      if (!res.ok) {
        setAuthMessage(payload.error ?? `Login failed (HTTP ${res.status})`);
        return;
      }
      if (loginKey.trim()) setApiKeyInput(loginKey.trim());
      setLoginPass("");
      setLoginKey("");
      if (payload.role) setRole(payload.role);
      setSession((prev) => ({ ...prev, checked: true, authenticated: true, actor: payload.actor ?? prev.actor, role: payload.role ?? prev.role }));
      setToast(`Signed in as ${payload.actor ?? "operator"} (${payload.role ?? role})`);
      await load();
      await loadEvals();
      await loadK8s();
      await loadObservability();
    } catch (err) {
      setAuthMessage(err instanceof Error ? err.message : "Sign-in request failed");
    }
  };

  const signOut = async () => {
    try {
      await fetch(`${API_URL}/api/auth/logout`, { method: "POST" });
    } catch {
      // ignore network error while clearing session
    }
    setApiKeyInput("");
    setSession((prev) => ({ ...prev, checked: true, authenticated: false }));
    setToast("Signed out");
  };

  useEffect(() => {
    void loadSession();
    void load();
    void loadEvals();
    void loadK8s();
    void loadObservability();
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (session.checked && !session.authenticated) return;
      void load();
      void loadK8s();
      void loadObservability();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadSession, load, loadEvals, loadK8s, loadObservability, session.checked, session.authenticated]);

  useEffect(() => {
    if (view === "observability") {
      void loadLokiLogs();
      void loadTempoTraces();
    }
  }, [view, loadLokiLogs, loadTempoTraces]);

  useEffect(() => {
    const readHash = () => {
      const hash = window.location.hash.slice(1) as View;
      if (hash in viewLabels) setView(hash);
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    return () => window.removeEventListener("hashchange", readHash);
  }, []);

  const active = useMemo(() => snapshot.incidents.find((incident) => incident.id === selected) ?? snapshot.incidents[0] ?? emptyIncident, [snapshot, selected]);
  const activeReport = useMemo(() => snapshot.reports.find((report) => report.incidentId === selected) ?? snapshot.reports[0], [snapshot.reports, selected]);
  const predictiveWarning = useMemo(() => {
    for (const s of snapshot.services) {
      const pred = (s.anomalies ?? []).find((a) => a.detectionType === "predictive-ai");
      if (pred) return { service: s.name, detail: pred.detail, severity: pred.severity };
    }
    return null;
  }, [snapshot.services]);

  useEffect(() => {
    if (!active.id || !session.authenticated) {
      setSimilarStats(null);
      return;
    }
    let cancelled = false;
    fetch(`${API_URL}/api/incidents/${encodeURIComponent(active.id)}/similar`, { headers: authHeaders(), cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data) setSimilarStats(data as { count: number; resolved: number; lastFinalAction: string | null; medianMttrSeconds: number | null });
      })
      .catch(() => {
        if (!cancelled) setSimilarStats(null);
      });
    return () => {
      cancelled = true;
    };
  }, [active.id, session.authenticated, authHeaders]);
  const workflow = stages.map((stage) => active.timeline.find((item) => item.stage === stage) ?? { at: "", stage, message: "Waiting for live event", state: "queued" as const });
  const executionMode = active.investigation?.execution.mode ?? (snapshot.security?.executionMode ?? "simulate");
  const escalation = active.investigation?.escalation;

  const navigate = (next: View) => {
    setView(next);
    setMobileNavOpen(false);
    window.location.hash = next;
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const selectIncident = (incident: Incident) => {
    setSelected(incident.id);
    navigate("incidents");
  };

  const startSimulation = async (scenario = simScenario, service = simService, namespace = simNamespace) => {
    setActioning(true);
    try {
      const response = await fetch(`${API_URL}/api/simulations/start`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ scenario, service, namespace })
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Simulation blocked");
      setToast(`Started simulation '${scenario}' on ${service} (${namespace})`);
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not start simulation");
    } finally {
      setActioning(false);
    }
  };

  const resetSimulations = async (service?: string) => {
    setActioning(true);
    try {
      const response = await fetch(`${API_URL}/api/simulations/reset`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(service ? { service } : {})
      });
      if (!response.ok) throw new Error("Reset failed");
      setToast(service ? `Reset ${service} to healthy baseline` : "All failure simulations reset");
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Reset failed");
    } finally {
      setActioning(false);
    }
  };

  const setRemediationMode = async (remediationMode: "autonomous" | "approval_required") => {
    setActioning(true);
    try {
      const response = await fetch(`${API_URL}/api/settings/remediation-mode`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ remediationMode })
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error ?? "Settings update failed");
      }
      setToast(remediationMode === "autonomous" ? "Autonomous safe remediation enabled" : "Approval is required before every remediation");
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not update remediation mode");
    } finally {
      setActioning(false);
    }
  };

  const saveThresholds = async () => {
    setActioning(true);
    try {
      const response = await fetch(`${API_URL}/api/settings/thresholds`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify(thresholdForm)
      });
      if (!response.ok) throw new Error("Failed to save thresholds");
      setToast("Detection thresholds updated");
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Threshold update failed");
    } finally {
      setActioning(false);
    }
  };

  const decideApproval = async (decision: "approve" | "reject") => {
    if (!active.id) return;
    setActioning(true);
    try {
      const response = await fetch(`${API_URL}/api/incidents/${active.id}/${decision}`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ operator: `SRE (${role})` })
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error ?? "Approval action failed");
      }
      setToast(decision === "approve" ? "Plan approved; Sentinel is executing recovery" : "Plan rejected; saved for human follow-up");
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not update approval request");
    } finally {
      setActioning(false);
    }
  };

  const reanalyzeIncident = async (id: string) => {
    if (!id) return;
    setReanalyzing(true);
    try {
      const res = await fetch(`${API_URL}/api/incidents/${encodeURIComponent(id)}/reanalyze`, { method: "POST", headers: authHeaders(), body: JSON.stringify({}) });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setToast(`Re-analyzing ${id} with active RCA engine`);
      window.setTimeout(() => { void load(); }, 1500);
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Could not re-analyze incident");
    } finally {
      setReanalyzing(false);
    }
  };

  const toggleKillSwitch = async (next: boolean) => {
    setActioning(true);
    try {
      const res = await fetch(`${API_URL}/api/admin/kill-switch`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ killSwitch: next })
      });
      const data = await res.json() as { error?: string; killSwitch?: boolean };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setToast(data.killSwitch ? "Emergency Kill Switch ENABLED — all remediation halted" : "Emergency Kill Switch DISABLED");
      await load();
    } catch (err) {
      setToast(err instanceof Error ? err.message : "Kill switch update failed");
    } finally {
      setActioning(false);
    }
  };

  const exportJsonSnapshot = () => {
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `sentinel-snapshot-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const runDiagnosisEval = async (mode: "deterministic" | "genai" | "compare", useJudge = false) => {
    setEvalRunning(true);
    setToast(`Running ${mode} evaluation suite...`);
    try {
      const response = await fetch(`${API_URL}/api/evals/run`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ mode, use_judge: useJudge })
      });
      if (!response.ok) throw new Error("Eval run failed");
      const report = await response.json() as EvalReport;
      setEvalState((prev) => prev ? { ...prev, analyzerReachable: true, latest: report } : { analyzerReachable: true, llm: { enabled: false, primary: { provider: "disabled", model: "", baseUrl: "", configured: false }, circuitBreaker: { state: "closed", failures: 0 } }, cases: [], latest: report });
      setToast(`Evaluation ${report.runId}: ${report.summary.passedCases}/${report.summary.totalCases} passed (${report.summary.passRate}%)`);
    } catch {
      setToast("Could not run evaluation: verify analyzer & permissions");
    } finally {
      setEvalRunning(false);
    }
  };

  const runLiveBenchmark = async () => {
    setBenchRunning(true);
    setToast("Running 100-request concurrent API benchmark...");
    try {
      const response = await fetch(`${API_URL}/api/evals/benchmark`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ total_requests: 100, concurrency: 20, endpoint: "/health" })
      });
      if (!response.ok) throw new Error("Benchmark failed");
      const bench = await response.json() as BenchmarkResult;
      setEvalState((prev) => prev ? { ...prev, benchmark: bench } : prev);
      setToast(`Benchmark complete: ${bench.throughputRps} req/s · p95 ${bench.apiLatencyMs.p95}ms`);
    } catch {
      setToast("Live API benchmark failed");
    } finally {
      setBenchRunning(false);
    }
  };

  const diag = active.investigation?.diagnosis;
  const diagLabel = diag?.isGeminiGenerated ? "GEMINI AI" : diag?.mode ? diag.mode.toUpperCase() : "DETERMINISTIC";
  const k8s = k8sStatus ?? snapshot.kubernetes ?? null;

  return <main className="shell">
    <div className={`sidebar-backdrop ${mobileNavOpen ? "open" : ""}`} onClick={() => setMobileNavOpen(false)} aria-hidden="true" />
    <aside className={`sidebar ${mobileNavOpen ? "open" : ""}`} aria-label="Primary navigation">
      <div className="brand"><div className="brand-mark"><Icon name="shield" size={21} /></div><span>SENTINEL<span className="brand-dot">.AI</span></span></div>
      <div className="workspace-label">AUTONOMOUS OPS</div>
      <button className="workspace" onClick={() => navigate("settings")}><span className="avatar">S</span><span>Role: {role.toUpperCase()}</span><span className="chevron">⌄</span></button>
      <nav>
        <button className={`nav-item ${view === "command" ? "active" : ""}`} onClick={() => navigate("command")}><Icon name="grid" />Command Center</button>
        <button className={`nav-item ${view === "incidents" ? "active" : ""}`} onClick={() => navigate("incidents")}><Icon name="alert" /><span>Incidents</span><b>{snapshot.activeAlerts}</b></button>
        <button className={`nav-item ${view === "simulations" ? "active" : ""}`} onClick={() => navigate("simulations")}><Icon name="bolt" /><span>Failure Simulation</span>{(snapshot.metricsSummary?.activeSimulations ?? 0) > 0 && <b>{snapshot.metricsSummary?.activeSimulations}</b>}</button>
        <button className={`nav-item ${view === "observability" ? "active" : ""}`} onClick={() => navigate("observability")}><Icon name="pulse" />Observability & Map</button>
        <button className={`nav-item ${view === "agents" ? "active" : ""}`} onClick={() => navigate("agents")}><Icon name="nodes" />Agents, Logs & Audit</button>
        <button className={`nav-item ${view === "evals" ? "active" : ""}`} onClick={() => { navigate("evals"); void loadEvals(); }}><Icon name="spark" /><span>Performance Eval</span>{evalState?.latest && <b>{evalState.latest.summary.passRate}%</b>}</button>
        <button className={`nav-item ${view === "reports" ? "active" : ""}`} onClick={() => navigate("reports")}><Icon name="report" /><span>Reports</span><b>{snapshot.reports.length}</b></button>
        <button className={`nav-item ${view === "runbooks" ? "active" : ""}`} onClick={() => navigate("runbooks")}><Icon name="terminal" />Runbooks</button>
      </nav>
      <div className="nav-bottom">
        <button className={`nav-item ${view === "settings" ? "active" : ""}`} onClick={() => navigate("settings")}><Icon name="settings" />Config & Security</button>
        {session.authenticated && (
          <button className="nav-item" onClick={() => void signOut()} aria-label="Sign out"><Icon name="logout" />Sign Out</button>
        )}
        <div className="user"><span className="user-avatar">{role.slice(0, 2).toUpperCase()}</span><span><strong>{session.actor || "Sentinel SRE"}</strong><small>{snapshot.security?.executionMode?.toUpperCase() ?? "SIMULATE"}</small></span><span>···</span></div>
      </div>
    </aside>

    <section className="canvas">
      <header className="topbar">
        <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
          <button className="mobile-menu-btn" onClick={() => setMobileNavOpen((o) => !o)} aria-label="Toggle navigation menu"><Icon name="menu" size={18} /></button>
          <div>
            <p className="eyebrow">AUTONOMOUS SRE / {viewLabels[view].toUpperCase()}</p>
            <h1>{view === "command" ? <>Autonomous Self-Healing Control Plane <span>✦</span></> : viewLabels[view]}</h1>
            <p className="sub">Watching <b>{snapshot.services.length} services</b> · <b>{snapshot.activeAlerts} active incidents</b> · MTTD <b>{snapshot.metricsSummary?.mttdSeconds ?? 0}s</b> · MTTR <b>{snapshot.metricsSummary?.mttrSeconds ?? 0}s</b></p>
          </div>
        </div>
        <div className="top-actions">
          <button
            type="button"
            className={`kill-switch-btn ${snapshot.settings.killSwitch ? "active" : ""}`}
            disabled={actioning || !session.authenticated}
            onClick={() => void toggleKillSwitch(!snapshot.settings.killSwitch)}
            title="Emergency stop all automated remediation"
          >
            {snapshot.settings.killSwitch ? "Kill Switch: ON" : "Kill Switch: OFF"}
          </button>
          <div className={`live-pill ${live ? "connected" : ""}`}><i />{live ? "Control plane live" : "Offline"}</div>
          <button className="icon-button" onClick={() => navigate("simulations")} aria-label="Open failure simulator"><Icon name="bolt" /></button>
          <button className="profile" onClick={() => navigate("settings")} aria-label="Open security settings">{role.slice(0, 2).toUpperCase()}</button>
        </div>
      </header>

      {session.checked && !session.authenticated ? (
        <section className="panel auth-panel" aria-label="Sign in">
          <div className="panel-title"><h3>Sentinel Control Plane Sign In</h3><span className="mcp-badge">{session.authRequired ? "AUTH REQUIRED" : "SESSION CLOSED"}</span></div>
          <p className="muted" style={{ marginTop: 8 }}>Authenticate with an operator/admin account or API key to access live telemetry, approvals, and audit trails.</p>
          <form className="auth-form" onSubmit={(e) => void signIn(e)}>
            <label><span>Username</span><input type="text" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} placeholder="Optional username" /></label>
            <label><span>Password</span><input type="password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} placeholder="Password" /></label>
            <label><span>Or API Key</span><input type="password" value={loginKey} onChange={(e) => setLoginKey(e.target.value)} placeholder="X-API-Key / Bearer token" /></label>
            {authMessage && <small className="red-text">{authMessage}</small>}
            <button type="submit" className="launch-button">Sign In to Control Plane</button>
          </form>
        </section>
      ) : <>

        {apiError && <div className="banner" style={{ borderColor: "#f87171", background: "#fff5f5" }}><span className="banner-icon"><Icon name="alert" size={17} /></span><span><b>API Error:</b> {apiError} — showing last received state while retrying.</span><button onClick={() => { void load(); void loadK8s(); }}>Retry now <Icon name="arrow" size={15} /></button></div>}
        {view === "command" && <div className="banner"><span className="banner-icon"><Icon name="spark" size={17} /></span><span>{active.id ? <><b>{active.status.toUpperCase()}:</b> {active.title} in <code>{active.service}</code></> : <><b>Prediction ready:</b> start the rising-latency simulation to see an early warning from recent telemetry.</>}</span><button onClick={() => active.id ? selectIncident(active) : navigate("simulations")}>{active.id ? "Inspect incident" : "Run prediction demo"} <Icon name="arrow" size={15} /></button></div>}
        {active.approval?.status === "pending" && <section className="approval-card"><div><p className="eyebrow">OPERATOR APPROVAL REQUIRED</p><b>{active.investigation?.plan.action ?? "Scoped remediation"} is ready; awaiting human authorization.</b><small>Target: {active.investigation?.plan.target ?? active.service} · {active.investigation?.plan.rationale ?? "Sentinel safety policy passed."}</small></div><div className="approval-actions"><button className="plain-button reject-button" disabled={actioning} onClick={() => void decideApproval("reject")}>Reject</button><button className="launch-button" disabled={actioning} onClick={() => void decideApproval("approve")}>{actioning ? "Updating..." : "Approve safe action"}</button></div></section>}

        {view === "command" ? <>
          <LiveStatCards snapshot={snapshot} evalState={evalState} />
          <div className="main-grid">
            <section className="investigation-card panel">
              <div className="panel-head"><div><p className="eyebrow">ACTIVE INVESTIGATION & RECOVERY</p><h2>{active.title}</h2><div className="meta"><span className={`severity ${active.severity}`}>{active.severity}</span><span>{active.id || "STANDBY"}</span><span>•</span><span>{active.service}</span><span>•</span><span>{active.detectionMethod ?? "monitor"}</span></div></div><span className="mcp-badge">{executionMode.toUpperCase()}</span></div>
              <div className="incident-progress"><div className="progress-label"><span>Recovery progress</span><b>{active.recoveryProgress}%</b></div><div className="progress"><i style={{ width: `${active.recoveryProgress}%` }} /></div></div>
              <div className="workflow-label"><span>6-AGENT PIPELINE</span><small>Monitor → Detect → Diagnose → Plan → Safety → Heal → Verify</small></div>
              <div className="workflow">{workflow.map((item, index) => <div className="workflow-row" key={item.stage}><div className={`stage-dot ${item.state}`}><span>{item.state === "complete" ? "✓" : index + 1}</span></div><div className="stage-copy"><b>{item.stage.replace(/^./, (c) => c.toUpperCase())} stage</b><span>{formatTimestamp(item.at)} - {item.message}</span></div>{item.state === "active" && <span className="running">RUNNING</span>}{item.state === "blocked" && <span className="blocked">BLOCKED</span>}</div>)}</div>
              <div className="root-cause">
                <div className="root-icon"><Icon name="spark" size={18} /></div>
                <div>
                  <p>ROOT CAUSE DIAGNOSIS <span>{active.investigation ? `${Math.round(active.investigation.confidence * 100)}% (${diag?.confidenceLevel ?? "calibrated"})` : "Awaiting evidence"}</span><span className={`diag-badge ${diag?.isGeminiGenerated ? "gemini" : ""}`}>{diagLabel}{diag?.model ? ` · ${diag.model}` : ""}</span></p>
                  <strong>{active.investigation?.rootCause ?? active.summary ?? "No live incident selected."}</strong>
                  <small>{diag?.reasoning ?? "Evidence is correlated across telemetry, logs, Kubernetes events, and service dependencies."}</small>
                  {diag?.businessImpact && <small><b>Impact:</b> {diag.businessImpact} · <b>Risk:</b> {diag.recoveryRisk ?? "low"}</small>}
                </div>
              </div>
            </section>

            <aside className="right-stack">
              <section className="panel alerts-panel">
                <div className="panel-title"><h3>Quick Failure Simulator</h3><span className="live-dot">SANDBOX</span></div>
                <p className="muted">Trigger a real controlled fault in <code>demo</code> to test end-to-end self-healing.</p>
                <div className="quick-sim-form">
                  <select value={simScenario} onChange={(e) => setSimScenario(e.target.value as SimulationScenario)}>
                    {SCENARIO_LIST.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                  </select>
                  <select value={simService} onChange={(e) => setSimService(e.target.value)}>
                    <option value="driver-service">driver-service</option>
                    <option value="pricing-service">pricing-service</option>
                    <option value="payment-service">payment-service</option>
                    <option value="ride-gateway">ride-gateway</option>
                  </select>
                </div>
                <div className="sim-btn-row">
                  <button className="launch-button" disabled={actioning} onClick={() => void startSimulation()}>Inject Failure</button>
                  <button className="plain-button" disabled={actioning} onClick={() => void resetSimulations()}>Reset All</button>
                </div>
              </section>
              <section className="panel actions-panel">
                <div className="panel-title"><h3>Safe action gate</h3><Icon name="shield" size={17} /></div>
                <p>Only allowlisted, namespace-scoped, reversible actions execute.</p>
                <div className="policy-line"><span>Allowed</span><b>Scale · Restart · Rollback</b></div>
                <div className="policy-line"><span>Mode</span><b className="safe">{snapshot.settings.remediationMode.toUpperCase()}</b></div>
                <div className="policy-line"><span>Kill Switch</span><b className={snapshot.settings.killSwitch ? "red-text" : "safe"}>{snapshot.settings.killSwitch ? "ENABLED" : "STANDBY"}</b></div>
                <div className="policy-line"><span>Audit Chain</span><b>{snapshot.auditIntegrity?.valid ? `VERIFIED (${snapshot.auditIntegrity.checkedCount})` : "CHECK"}</b></div>
                {escalation?.required && <p className="escalation">Escalation: {escalation.details.join(" ")}</p>}
              </section>
            </aside>
          </div>

          <div className="bottom-grid">
            <section className="panel service-panel">
              <div className="panel-title"><h3>Infrastructure & Service Health</h3><span className="live-dot">LIVE</span></div>
              <div className="service-table">
                {snapshot.services.length === 0 ? <p className="muted">No telemetry ingested yet. Launch a simulation or start load traffic.</p> : snapshot.services.map((service) => (
                  <div className="service-row" key={service.name}>
                    <span className={`health-dot ${service.health}`} />
                    <b>{service.name}</b>
                    <span className="service-health">{healthLabel[service.health]} · {formatTimestamp(service.lastSeen)}</span>
                    <span>{service.latency} ms · CPU {service.cpuPercent ?? 0}%</span>
                    <span className={service.errorRate > 2 ? "red-text" : "muted"}>{service.errorRate}% err · Mem {service.memoryPercent ?? 0}%</span>
                  </div>
                ))}
              </div>
            </section>
            <DependencyTopologySvg snapshot={snapshot} />
          </div>

          <section className="panel service-panel" style={{ marginTop: 15 }}>
            <div className="panel-title">
              <h3>Kubernetes Cluster & Workload Replicas</h3>
              <span className="mcp-badge">{k8s?.connected ? `CONNECTED · ${k8s.context ?? "cluster"} (${k8s.serverVersion ?? "k8s"})` : k8s?.enabled === false ? "SIMULATION MODE" : "DISCONNECTED"}</span>
            </div>
            {!k8s ? <p className="muted">Checking Kubernetes cluster connection...</p> : !k8s.connected ? (
              <p className="muted">{k8s.error ?? "Kubernetes cluster monitor offline."}</p>
            ) : (
              <div className="k8s-cluster-grid">
                <div>
                  <b>Nodes ({k8s.summary.nodesReady}/{k8s.summary.nodesTotal} Ready)</b>
                  <div className="k8s-pill-row">
                    {k8s.nodes.map((n) => <span key={n.name} className={`run-state ${n.ready ? "complete" : "blocked"}`}>{n.name}: {n.status} ({n.kubeletVersion})</span>)}
                  </div>
                </div>
                <div>
                  <b>Namespaces ({k8s.summary.namespacesTotal})</b>
                  <div className="k8s-pill-row">
                    {k8s.namespaces.map((ns) => <span key={ns.name} className="mcp-badge">{ns.name} ({ns.status})</span>)}
                  </div>
                </div>
                <div>
                  <b>Deployments ({k8s.summary.deploymentsHealthy}/{k8s.summary.deploymentsTotal} Healthy)</b>
                  <div className="k8s-pill-row">
                    {k8s.deployments.length === 0 ? <small className="muted">No deployments in monitored namespaces yet.</small> : k8s.deployments.map((d) => (
                      <span key={`${d.namespace}/${d.name}`} className={`run-state ${d.healthy ? "complete" : "blocked"}`}>{d.name} {d.readyReplicas}/{d.desiredReplicas}</span>
                    ))}
                  </div>
                </div>
                <div>
                  <b>Pods ({k8s.summary.podsRunning} Healthy / {k8s.summary.podsUnhealthy} Unhealthy)</b>
                  <div className="k8s-pill-row">
                    {k8s.pods.length === 0 ? <small className="muted">No pods found in monitored namespaces.</small> : k8s.pods.map((p) => (
                      <span key={`${p.namespace}/${p.name}`} className={`run-state ${p.healthy ? "complete" : "blocked"}`}>{p.service}: {p.reason}{p.restarts > 0 ? ` (${p.restarts} restarts)` : ""}</span>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>
        </> : <section className="workspace-view">
          {view === "incidents" && <>
            <div className="view-intro"><p>Review telemetry alerts and optional diagnosis and recovery activity.</p><button className="plain-button" onClick={() => void load()}>Refresh</button></div>
            <div className="view-grid incidents-view">
              <section className="panel list-panel">
                <div className="panel-title"><h3>Incident History</h3><span className="count-pill">{snapshot.incidents.length}</span></div>
                {snapshot.incidents.length === 0 ? <p className="muted report-empty">No incidents recorded yet.</p> : snapshot.incidents.map((incident) => (
                  <button className={`incident-list-row ${incident.id === active.id ? "selected" : ""}`} key={incident.id} onClick={() => setSelected(incident.id)}>
                    <span className={`severity-dot ${incident.severity}`} />
                    <span><b>{incident.title}</b><small>{incident.id} · {incident.service} · {incident.detectionMethod ?? "auto"}</small></span>
                    <strong className={incident.status}>{incident.status}</strong>
                  </button>
                ))}
              </section>
              <section className="panel detail-panel">
                <div className="panel-title">
                  <h3>{active.id || "Incident Detail"}</h3>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    {active.id && (
                      <>
                        <button className="plain-button" disabled={reanalyzing} onClick={() => void reanalyzeIncident(active.id)}>
                          {reanalyzing ? "Analyzing..." : "Re-Analyze"}
                        </button>
                        <a className="plain-button" href={`/api/incidents/${encodeURIComponent(active.id)}/report`}>Postmortem .md</a>
                        <a className="plain-button" href={`/api/incidents/${encodeURIComponent(active.id)}/report?format=json`}>.json</a>
                      </>
                    )}
                    <span className={`severity ${active.severity}`}>{active.severity}</span>
                  </div>
                </div>
                <h2>{active.title}</h2>
                <p className="detail-summary">{diag?.incidentSummary ?? active.investigation?.rootCause ?? active.summary ?? active.signal}</p>
                <div className="detail-stats">
                  <span><b>{active.investigation?.plan.action ?? "pending"}</b>Action ({diag?.recoveryRisk ?? "low"} risk)</span>
                  <span><b>{diag?.mode ?? "deterministic"}</b>Provenance</span>
                  <span><b>{active.investigation?.recoveryTiming ? `${active.investigation.recoveryTiming.durationMs} ms` : active.status}</b>Recovery timing</span>
                </div>
                {active.investigation?.critiqueNote && (
                  <div className="report-section">
                    <h3>AI Critique / Double-Check</h3>
                    <p>{active.investigation.critiqueNote}</p>
                  </div>
                )}
                {similarStats && similarStats.count > 0 && (
                  <div className="report-section">
                    <h3>Similar Past Incidents ({similarStats.count})</h3>
                    <p>
                      Resolved: {similarStats.resolved}/{similarStats.count}
                      {similarStats.lastFinalAction ? ` · Prior effective action: ${similarStats.lastFinalAction}` : ""}
                      {similarStats.medianMttrSeconds !== null ? ` · Median MTTR: ${similarStats.medianMttrSeconds}s` : ""}
                    </p>
                  </div>
                )}
                {(active.investigation?.evidenceItems?.length ?? 0) > 0 && (
                  <div className="report-section">
                    <h3>Bound Evidence Ledger ({active.investigation!.evidenceItems!.length})</h3>
                    <ul>
                      {active.investigation!.evidenceItems!.map((ev) => (
                        <li key={ev.id}>
                          <code>{ev.id}</code> [{ev.kind}/{ev.source}] <b>{ev.query}</b>: {ev.observed}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {active.correlatedSignals && active.correlatedSignals.length > 1 && (
                  <div className="report-section"><h3>Correlated Signals ({active.correlatedSignals.length})</h3><ul>{active.correlatedSignals.map((s) => <li key={s}>{s}</li>)}</ul></div>
                )}
                {diag && (
                  <div className="report-section">
                    <h3>{diag.isGeminiGenerated ? "Gemini AI Diagnosis" : "AI / Deterministic Diagnosis"}</h3>
                    <p><b>Root cause:</b> {diag.probableRootCause ?? diag.rootCause}</p>
                    <p><b>Affected services:</b> {(diag.affectedServices ?? [active.service]).join(", ")}</p>
                    <p><b>Verification strategy:</b> {diag.verificationStrategy}</p>
                    <p><b>Cost insight:</b> {diag.costOptimizationNote}</p>
                  </div>
                )}
                {active.investigation?.beforeHealth && active.investigation?.afterHealth && (
                  <div className="report-section">
                    <h3>Before vs After Recovery Verification</h3>
                    <div className="before-after-grid">
                      <div><b>Before</b><small>p95: {String(active.investigation.beforeHealth.p95LatencyMs ?? 0)} ms · Err: {String(active.investigation.beforeHealth.errorRate ?? 0)}% · CPU: {String(active.investigation.beforeHealth.cpuPercent ?? 0)}%</small></div>
                      <div><b>After</b><small>p95: {String(active.investigation.afterHealth.p95LatencyMs ?? 0)} ms · Err: {String(active.investigation.afterHealth.errorRate ?? 0)}% · CPU: {String(active.investigation.afterHealth.cpuPercent ?? 0)}%</small></div>
                    </div>
                  </div>
                )}
                {active.investigation?.observability && (
                  <div className="report-section">
                    <h3>Live Prometheus, Loki & Tempo Evidence</h3>
                    <p><b>Prometheus:</b> {active.investigation.observability.prometheus?.detail ?? "unavailable"}</p>
                    <p><b>Loki Logs:</b> {active.investigation.observability.loki?.detail ?? "unavailable"}</p>
                    <p><b>Tempo Traces:</b> {active.investigation.observability.tempo?.detail ?? "unavailable"}</p>
                    {(active.investigation.observability.tempo?.traceIds ?? []).length > 0 && (
                      <div className="k8s-pill-row" style={{ marginTop: 6 }}>
                        {active.investigation.observability.tempo!.traceIds.slice(0, 5).map((tid) => (
                          <button key={tid} className="plain-button" onClick={() => void inspectTrace(tid)}>Inspect trace {tid.slice(0, 12)}…</button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            </div>
          </>}

          {view === "simulations" && <>
            <div className="view-intro"><p>Execute controlled failure scenarios only in authorized test namespaces ({snapshot.settings.allowedNamespaces.join(", ")}). Production is always blocked.</p><button className="plain-button" disabled={actioning} onClick={() => void resetSimulations()}>Reset all simulations</button></div>
            <div className="view-grid">
              <section className="panel detail-panel">
                <div className="panel-title"><h3>Launch Controlled Failure</h3><span className="mcp-badge">10 SCENARIOS</span></div>
                <div className="sim-controls">
                  <label><span>Target Service</span><select value={simService} onChange={(e) => setSimService(e.target.value)}><option value="driver-service">driver-service</option><option value="pricing-service">pricing-service</option><option value="payment-service">payment-service</option><option value="ride-gateway">ride-gateway</option><option value="checkout-service">checkout-service</option></select></label>
                  <label><span>Target Namespace</span><select value={simNamespace} onChange={(e) => setSimNamespace(e.target.value)}><option value="demo">demo (authorized)</option><option value="staging">staging (authorized)</option><option value="production">production (blocked test)</option></select></label>
                </div>
                <div className="scenario-grid">
                  {SCENARIO_LIST.map((s) => (
                    <button key={s.id} className="scenario-card" disabled={actioning} onClick={() => void startSimulation(s.id, simService, simNamespace)}>
                      <b>{s.label}</b>
                      <small>{s.description}</small>
                    </button>
                  ))}
                </div>
              </section>
              <section className="panel detail-panel">
                <div className="panel-title"><h3>Active Simulations</h3><span className="count-pill">{(snapshot.simulations ?? []).length}</span></div>
                {(snapshot.simulations ?? []).length === 0 ? <p className="muted report-empty">No simulations currently running. Select any scenario on the left to inject a fault and trigger automatic detection + self-healing.</p> : (
                  <div className="eval-case-table">
                    {(snapshot.simulations ?? []).map((sim) => (
                      <div className="eval-case-row" key={sim.id}>
                        <div><b>{sim.scenario} → {sim.service}</b><small>{sim.description} · Started {formatTimestamp(sim.startedAt)} · {sim.samplesEmitted} samples</small></div>
                        <span className={`severity ${sim.severity}`}>{sim.severity}</span>
                        <button className="plain-button" onClick={() => void resetSimulations(sim.service)}>Stop & Heal</button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>}

          {view === "observability" && <>
            <div className="view-intro">
              <p>Live Prometheus, Grafana, Loki, Tempo, OpenTelemetry, Kubernetes cluster state, and service topology updated at {formatTimestamp(obsMetrics?.collectedAt ?? snapshot.generatedAt)}.</p>
              <div className="eval-actions">
                <a className="plain-button" href={obsStatus?.grafanaPublicUrl ?? "http://localhost:30300"} target="_blank" rel="noreferrer">Open Grafana UI ↗</a>
                <button className="plain-button" onClick={() => { void load(); void loadK8s(); void loadObservability(); void loadLokiLogs(); void loadTempoTraces(); }}>Refresh Stack</button>
              </div>
            </div>

            <section className="panel eval-panel" style={{ marginTop: 0, marginBottom: 15 }}>
              <div className="panel-title">
                <h3>Observability Stack Status & Prometheus Scrape Targets</h3>
                <span className="mcp-badge">{obsStatus?.prometheusTargets.available ? `${obsStatus.prometheusTargets.up}/${obsStatus.prometheusTargets.total} TARGETS UP` : "CHECKING"}</span>
              </div>
              {!obsStatus ? <p className="muted" style={{ marginTop: 10 }}>Checking Prometheus, Alertmanager, Loki, Tempo, OTel Collector, and Grafana...</p> : (
                <div className="k8s-pill-row" style={{ marginTop: 10 }}>
                  {Object.values(obsStatus.components).map((comp) => (
                    <span key={comp.name} className={`run-state ${comp.available ? "complete" : "blocked"}`} title={comp.detail}>
                      {comp.name}: {comp.available ? "HEALTHY" : "UNAVAILABLE"}
                    </span>
                  ))}
                </div>
              )}
            </section>

            <section className="panel eval-panel" style={{ marginTop: 0, marginBottom: 15 }}>
              <div className="panel-title">
                <h3>Prometheus Live Cluster, Pod & Application Metrics</h3>
                <span className="mcp-badge">{obsMetrics?.available ? `PROMETHEUS LIVE · ${formatTimestamp(obsMetrics.collectedAt)}` : "PROMETHEUS UNAVAILABLE"}</span>
              </div>
              {!obsMetrics || !obsMetrics.available || !obsMetrics.infrastructure ? (
                <p className="muted" style={{ marginTop: 10 }}>{obsMetrics?.error ?? "Prometheus metrics endpoint unavailable — real data only (no mock metrics)."}</p>
              ) : (
                <>
                  <div className="stats-grid" style={{ marginTop: 12, marginBottom: 14 }}>
                    <article className="stat-card"><div className="stat-label">CLUSTER CPU</div><strong>{obsMetrics.infrastructure.cpuUtilizationPercent}%</strong><p className="muted">{obsMetrics.infrastructure.cpuCoresUsed} / {obsMetrics.infrastructure.cpuCoresCapacity} cores</p></article>
                    <article className="stat-card"><div className="stat-label">CLUSTER MEMORY</div><strong>{obsMetrics.infrastructure.memoryUtilizationPercent}%</strong><p className="muted">{obsMetrics.infrastructure.memoryUsedMb} / {obsMetrics.infrastructure.memoryCapacityMb} MiB</p></article>
                    <article className="stat-card"><div className="stat-label">DISK FS USAGE</div><strong>{obsMetrics.infrastructure.diskUsedGb}<small> GB</small></strong><p className="muted">Container ephemeral/root FS</p></article>
                    <article className="stat-card"><div className="stat-label">NETWORK RX / TX</div><strong>{obsMetrics.infrastructure.networkRxKbps}<small> KB/s</small></strong><p className="muted">Tx: {obsMetrics.infrastructure.networkTxKbps} KB/s</p></article>
                  </div>
                  <div className="k8s-cluster-grid">
                    <div>
                      <b>Application RED Metrics from Prometheus ({obsMetrics.applications.length})</b>
                      <div className="eval-case-table">
                        {obsMetrics.applications.length === 0 ? <small className="muted">Generate traffic on ride-gateway to populate HTTP rate/latency histograms.</small> : obsMetrics.applications.map((a) => (
                          <div className="eval-case-row" key={`${a.namespace}/${a.service}`}>
                            <div><b>{a.namespace}/{a.service}</b><small>RPS: {a.rps}/s · 5xx Err: {a.errorRatePercent}% · p95: {a.p95LatencyMs} ms</small></div>
                            <span className={`run-state ${a.up === false || a.errorRatePercent > 10 ? "blocked" : "complete"}`}>{a.up === false ? "DOWN" : "UP"}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div>
                      <b>Prometheus Alerts ({obsMetrics.firingAlerts.length} active / {obsStatus?.recentAlerts.length ?? 0} logged)</b>
                      <div className="eval-case-table">
                        {obsMetrics.firingAlerts.length === 0 && (obsStatus?.recentAlerts.length ?? 0) === 0 ? (
                          <small className="muted">No active or recent Prometheus Alertmanager alerts.</small>
                        ) : (
                          <>
                            {obsMetrics.firingAlerts.map((a, idx) => (
                              <div className="eval-case-row" key={`${a.name}-${idx}`}>
                                <div><b>{a.name} ({a.state})</b><small>{a.namespace}/{a.service} · {a.summary}</small></div>
                                <span className={`severity ${a.severity}`}>{a.severity}</span>
                              </div>
                            ))}
                            {(obsStatus?.recentAlerts ?? []).slice(0, 6).map((a) => (
                              <div className="eval-case-row" key={a.id}>
                                <div><b>{a.alertname} ({a.status})</b><small>{a.namespace}/{a.service} · {a.summary}</small></div>
                                <span className={`run-state ${a.status === "firing" ? "blocked" : "complete"}`}>{a.incidentId ?? a.status}</span>
                              </div>
                            ))}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </section>

            <div className="view-grid" style={{ marginBottom: 15 }}>
              <section className="panel detail-panel">
                <div className="panel-title">
                  <h3>Logs Explorer (Loki + Alloy)</h3>
                  <span className="mcp-badge">{lokiLogs?.available ? `${lokiLogs.entries.length} LOGS` : "UNAVAILABLE"}</span>
                </div>
                <div className="log-filter-grid">
                  <select value={logFilters.namespace} onChange={(e) => setLogFilters({ ...logFilters, namespace: e.target.value })}>
                    <option value="all">All namespaces</option>
                    <option value="demo">demo</option>
                    <option value="sentinel-system">sentinel-system</option>
                    <option value="monitoring">monitoring</option>
                  </select>
                  <input placeholder="Service filter" value={logFilters.service} onChange={(e) => setLogFilters({ ...logFilters, service: e.target.value })} />
                  <select value={logFilters.severity} onChange={(e) => setLogFilters({ ...logFilters, severity: e.target.value })}>
                    <option value="all">All levels</option>
                    <option value="error">error</option>
                    <option value="warn">warn</option>
                    <option value="info">info</option>
                  </select>
                  <input placeholder="Search text / traceId" value={logFilters.search} onChange={(e) => setLogFilters({ ...logFilters, search: e.target.value })} />
                  <button className="plain-button" onClick={() => void loadLokiLogs()}>Query Loki</button>
                </div>
                {!lokiLogs?.available ? <p className="muted" style={{ marginTop: 10 }}>{lokiLogs?.error ?? "Loki unreachable."}</p> : (
                  <div className="eval-case-table" style={{ maxHeight: 320, overflowY: "auto" }}>
                    {lokiLogs.entries.length === 0 ? <small className="muted">No matching Loki log entries in the last hour.</small> : lokiLogs.entries.map((entry, idx) => (
                      <div className="eval-case-row" key={`${entry.timestamp}-${idx}`}>
                        <div>
                          <b>{formatTimestamp(entry.timestamp)} · {entry.namespace}/{entry.service} ({entry.pod})</b>
                          <small>{entry.message}</small>
                        </div>
                        <span className={`run-state ${entry.level === "error" ? "blocked" : "complete"}`}>{entry.level}</span>
                        {entry.traceId && <button className="plain-button" onClick={() => void inspectTrace(entry.traceId!)}>{entry.traceId.slice(0, 8)}…</button>}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="panel detail-panel">
                <div className="panel-title">
                  <h3>Distributed Tracing (Tempo + OTel)</h3>
                  <span className="mcp-badge">{tempoTraces?.available ? `${tempoTraces.traces.length} TRACES` : "UNAVAILABLE"}</span>
                </div>
                <div className="trace-filter-grid">
                  <select value={traceServiceFilter} onChange={(e) => { setTraceServiceFilter(e.target.value); void loadTempoTraces(e.target.value); }}>
                    <option value="">All services</option>
                    <option value="ride-gateway">ride-gateway</option>
                    <option value="driver-service">driver-service</option>
                    <option value="pricing-service">pricing-service</option>
                    <option value="payment-service">payment-service</option>
                    <option value="sentinel-api">sentinel-api</option>
                    <option value="sentinel-analyzer">sentinel-analyzer</option>
                  </select>
                  <button className="plain-button" onClick={() => void loadTempoTraces()}>Load Traces</button>
                </div>
                {!tempoTraces?.available ? <p className="muted" style={{ marginTop: 10 }}>{tempoTraces?.error ?? "Tempo unreachable."}</p> : (
                  <div className="eval-case-table" style={{ maxHeight: 220, overflowY: "auto" }}>
                    {tempoTraces.traces.length === 0 ? <small className="muted">No recent traces in Tempo. Send traffic to ride-gateway.</small> : tempoTraces.traces.map((t) => (
                      <button key={t.traceID} className="eval-case-row" style={{ width: "100%", textAlign: "left", cursor: "pointer" }} onClick={() => void inspectTrace(t.traceID)}>
                        <div><b>{t.rootServiceName} · {t.rootTraceName}</b><small className="mono">{t.traceID} · {t.durationMs} ms · {t.spanSetCount} spans</small></div>
                        <span className={`run-state ${t.errorCount > 0 ? "blocked" : "complete"}`}>{t.errorCount > 0 ? `${t.errorCount} err` : "ok"}</span>
                      </button>
                    ))}
                  </div>
                )}
                {selectedTrace && (
                  <div className="report-section" style={{ marginTop: 12 }}>
                    <h3>Trace Waterfall · <span className="mono">{selectedTrace.traceId}</span></h3>
                    {!selectedTrace.found ? <p className="muted">{selectedTrace.error ?? "Trace spans unavailable"}</p> : (
                      <div className="eval-case-table">
                        {selectedTrace.spans.map((sp) => (
                          <div className="eval-case-row" key={sp.spanId}>
                            <div><b>{sp.serviceName} → {sp.operationName}</b><small className="mono">span={sp.spanId}{sp.parentSpanId ? ` parent=${sp.parentSpanId}` : ""}{sp.errorMessage ? ` · ${sp.errorMessage}` : ""}</small></div>
                            <span className={`run-state ${sp.statusCode === 2 ? "blocked" : "complete"}`}>{sp.durationMs} ms</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {selectedTrace.correlatedLogs.length > 0 && (
                      <small className="muted" style={{ display: "block", marginTop: 8 }}>Correlated Loki Logs ({selectedTrace.correlatedLogs.length}): {selectedTrace.correlatedLogs[0]?.message}</small>
                    )}
                  </div>
                )}
              </section>
            </div>

            <section className="panel eval-panel" style={{ marginTop: 0, marginBottom: 15 }}>
              <div className="panel-title">
                <h3>Live Kubernetes Cluster, Nodes & Workloads</h3>
                <span className="mcp-badge">{k8s?.connected ? `${k8s.context ?? "cluster"} · ${k8s.serverVersion ?? ""} · ${formatTimestamp(k8s.checkedAt)}` : k8s?.enabled === false ? "SIMULATION ONLY" : "OFFLINE"}</span>
              </div>
              {!k8s || !k8s.connected ? (
                <p className="muted" style={{ marginTop: 10 }}>{k8s?.error ?? "Waiting for Kubernetes overview from Analyzer /k8s/overview."}</p>
              ) : (
                <>
                  <div className="k8s-cluster-grid" style={{ marginTop: 12 }}>
                    <div>
                      <b>Nodes ({k8s.summary.nodesReady}/{k8s.summary.nodesTotal} Ready)</b>
                      <div className="eval-case-table">
                        {k8s.nodes.map((n) => (
                          <div className="eval-case-row" key={n.name}>
                            <div><b>{n.name}</b><small>{n.kubeletVersion} · {n.osImage} ({n.architecture}) · CPU {n.cpuAllocatable} · Mem {n.memoryAllocatable}</small>{n.pressureConditions.length > 0 && <small className="red-text">Pressure: {n.pressureConditions.join(", ")}</small>}</div>
                            <span className={`run-state ${n.ready ? "complete" : "blocked"}`}>{n.status}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div>
                      <b>Deployments & Policies ({k8s.summary.deploymentsHealthy}/{k8s.summary.deploymentsTotal} Healthy)</b>
                      <div className="eval-case-table">
                        {k8s.deployments.length === 0 ? <small className="muted">No deployments found in monitored namespaces.</small> : k8s.deployments.map((d) => (
                          <div className="eval-case-row" key={`${d.namespace}/${d.name}`}>
                            <div><b>{d.namespace}/{d.name}</b><small>Ready {d.readyReplicas}/{d.desiredReplicas} · Available {d.availableReplicas} · Policy: {d.policyName ?? "default"} ({d.allowedActions.join(", ")})</small>{d.issue && <small className="red-text">{d.issue}</small>}</div>
                            <span className={`run-state ${d.healthy ? "complete" : "blocked"}`}>{d.readyReplicas}/{d.desiredReplicas}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="k8s-cluster-grid" style={{ marginTop: 14 }}>
                    <div>
                      <b>Pods ({k8s.summary.podsRunning} Running / {k8s.summary.podsUnhealthy} Unhealthy)</b>
                      <div className="eval-case-table">
                        {k8s.pods.length === 0 ? <small className="muted">No pods running.</small> : k8s.pods.map((p) => (
                          <div className="eval-case-row" key={`${p.namespace}/${p.name}`}>
                            <div><b>{p.name}</b><small>Service: {p.service} · Phase: {p.phase} · Ready: {String(p.ready)} · Restarts: {p.restarts} · Node: {p.nodeName || "unscheduled"}</small></div>
                            <span className={`run-state ${p.healthy ? "complete" : "blocked"}`}>{p.reason}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div>
                      <b>Kubernetes Services ({k8s.services.length}) & Namespaces ({k8s.namespaces.length})</b>
                      <div className="eval-case-table">
                        {k8s.services.map((s) => (
                          <div className="eval-case-row" key={`${s.namespace}/${s.name}`}>
                            <div><b>{s.namespace}/{s.name} ({s.type})</b><small>ClusterIP: {s.clusterIP} · Ports: {s.ports.join(", ")} · Ready endpoints: {s.readyEndpoints}</small></div>
                            <span className={`run-state ${s.healthy ? "complete" : "blocked"}`}>{s.readyEndpoints} ep</span>
                          </div>
                        ))}
                      </div>
                      <div className="k8s-pill-row" style={{ marginTop: 10 }}>
                        {k8s.namespaces.map((ns) => <span key={ns.name} className="mcp-badge">{ns.name}: {ns.status}</span>)}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </section>
            <div className="view-grid">
              <DependencyTopologySvg snapshot={snapshot} />
              <section className="panel telemetry-panel">
                <div className="panel-title"><h3>Live Service Metrics & Anomalies</h3><span className="live-dot">LIVE</span></div>
                {snapshot.services.length === 0 ? <p className="muted">Waiting for telemetry.</p> : (
                  <div className="eval-case-table">
                    {snapshot.services.map((s) => (
                      <div className="eval-case-row" key={s.name}>
                        <div><b>{s.name} ({s.health})</b><small>p95: {s.latency}ms · Err: {s.errorRate}% · CPU: {s.cpuPercent ?? 0}% · Mem: {s.memoryPercent ?? 0}% · DB Err: {s.dbErrorRate ?? 0}%</small>{(s.anomalies ?? []).map((a) => <small key={a.detail} className="red-text">[{anomalyLabel(a.detectionType)}] {a.detail}</small>)}</div>
                        <span className="mcp-badge">{s.rps ?? 0} rps</span>
                        <span className={`run-state ${s.health === "healthy" ? "complete" : "blocked"}`}>{s.health}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
            <TelemetryGraphs telemetry={snapshot.telemetry} />
            <CustomProbeRegistrar targets={snapshot.probeTargets ?? []} authHeaders={authHeaders} onUpdated={load} setToast={setToast} />
          </>}

          {view === "agents" && <>
            <div className="view-intro"><p>Specialized 6-agent trace, system operational logs, learned knowledge base, and tamper-evident SHA-256 audit log.</p></div>
            <div className="view-grid">
              <section className="panel agent-panel">
                <div className="panel-title"><h3>Multi-Agent Execution</h3><span className="mcp-badge">{diagLabel}</span></div>
                {(active.investigation?.agents ?? workflow.map((w) => ({ agent: `${w.stage} agent`, status: w.state, durationMs: 0, summary: w.message }))).map((a) => (
                  <div className="agent-run-row" key={a.agent}><span className={`stage-dot ${a.status === "complete" ? "complete" : a.status === "blocked" ? "blocked" : "queued"}`}>✓</span><div><b>{a.agent} ({a.durationMs}ms)</b><p>{a.summary}</p></div><span className={`run-state ${a.status}`}>{a.status}</span></div>
                ))}
              </section>
              <section className="panel detail-panel">
                <div className="panel-title"><h3>Historical Knowledge Base</h3><span className="count-pill">{(snapshot.knowledgeBase ?? []).length}</span></div>
                {(snapshot.knowledgeBase ?? []).length === 0 ? <p className="muted">Learned recovery outcomes will appear here after incidents complete.</p> : (
                  <div className="eval-case-table">
                    {(snapshot.knowledgeBase ?? []).map((kb) => (
                      <div className="eval-case-row" key={kb.id}>
                        <div><b>{kb.service} · {kb.action}</b><small>{kb.cause} · Success {kb.successRate}% ({kb.successCount}/{kb.resolutionCount}) · Avg {kb.avgRecoverySeconds}s</small></div>
                        <span className="mcp-badge">{kb.successRate}%</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
            <div className="view-grid" style={{ marginTop: 15 }}>
              <section className="panel logs-panel">
                <div className="panel-title"><h3>System Operational Logs</h3><span className="count-pill">{(snapshot.logs ?? []).length}</span></div>
                <pre>{(snapshot.logs ?? []).length === 0 ? "No system logs yet." : (snapshot.logs ?? []).slice(0, 25).map((l) => `${formatTimestamp(l.timestamp)} [${l.level.toUpperCase()}] ${l.service} (${l.source}): ${l.message}`).join("\n")}</pre>
              </section>
              <section className="panel detail-panel">
                <div className="panel-title"><h3>Tamper-Evident Audit Trail</h3><span className={`mcp-badge`}>{snapshot.auditIntegrity?.valid ? `SHA-256 VALID (${snapshot.auditIntegrity.checkedCount})` : "INVALID"}</span></div>
                <div className="eval-case-table">
                  {(snapshot.auditLog ?? []).slice(0, 10).map((a) => (
                    <div className="eval-case-row" key={a.id}>
                      <div><b>{a.action} → {a.target}</b><small>{a.actor} ({a.role}) · {a.details}</small><small className="mono">{a.hash.slice(0, 20)}…</small></div>
                      <span className={`run-state ${a.outcome === "blocked" ? "blocked" : "complete"}`}>{a.outcome}</span>
                    </div>
                  ))}
                </div>
              </section>
            </div>
            <PrivacyShieldTester authHeaders={authHeaders} setToast={setToast} />
          </>}

          {view === "evals" && <>
            <div className="view-intro">
              <p>Measure diagnosis accuracy, FPR/FNR, safety compliance, Gemini token cost, and live API throughput/concurrency.</p>
              <div className="eval-actions">
                <button className="plain-button" disabled={evalRunning} onClick={() => void runDiagnosisEval("deterministic")}>{evalRunning ? "Running..." : "Run offline eval"}</button>
                <button className="plain-button" disabled={evalRunning || !evalState?.llm.enabled} onClick={() => void runDiagnosisEval("genai")}>Run Gemini/LLM eval</button>
                <button className="plain-button" disabled={benchRunning} onClick={() => void runLiveBenchmark()}>{benchRunning ? "Benchmarking..." : "Run API load benchmark"}</button>
                <a className="plain-button" href="/api/evals/report/download?format=markdown">Download .md</a>
                <a className="plain-button" href="/api/evals/report/download?format=json">Download .json</a>
              </div>
            </div>
            <div className="stats-grid">
              <article className="stat-card"><div className="stat-label"><span className="mini-icon violet"><Icon name="spark" size={16} /></span>AI ENGINE</div><strong>{evalState?.llm.enabled ? evalState.llm.primary.provider.toUpperCase() : "FALLBACK"}</strong><p className="muted">{evalState?.llm.enabled ? `${evalState.llm.primary.model} · breaker ${evalState.llm.circuitBreaker.state}` : "Set GEMINI_API_KEY / LLM_API_KEY"}</p></article>
              <article className="stat-card"><div className="stat-label"><span className="mini-icon green"><Icon name="shield" size={16} /></span>ACCURACY & FPR/FNR</div><strong>{evalState?.latest ? `${evalState.latest.summary.passRate}%` : "—"}</strong><p className="green-text">{evalState?.latest ? `FPR ${evalState.latest.summary.falsePositiveRate ?? 0}% · FNR ${evalState.latest.summary.falseNegativeRate ?? 0}%` : `${evalState?.cases.length ?? 0} eval cases ready`}</p></article>
              <article className="stat-card"><div className="stat-label"><span className="mini-icon blue"><Icon name="pulse" size={16} /></span>API THROUGHPUT</div><strong>{evalState?.benchmark ? `${evalState.benchmark.throughputRps}` : "—"}<small> req/s</small></strong><p className="muted">{evalState?.benchmark ? `p95 ${evalState.benchmark.apiLatencyMs.p95}ms · ${evalState.benchmark.concurrentSuccessRate}% ok` : "Run API load benchmark"}</p></article>
              <article className="stat-card"><div className="stat-label"><span className="mini-icon rose"><Icon name="bolt" size={16} /></span>RESOURCES & COST</div><strong>{evalState?.benchmark ? `${evalState.benchmark.processResources.memoryMb}` : evalState?.latest?.summary.processMemoryMb ?? "—"}<small> MB</small></strong><p className="muted">{evalState?.latest ? `${evalState.latest.summary.totalTokens} tokens ($${(evalState.latest.summary.estimatedCostUsd ?? 0).toFixed(4)})` : "RSS memory & token cost"}</p></article>
            </div>
            <section className="panel eval-panel">
              <div className="panel-title"><h3>{evalState?.latest ? `Latest Evaluation · ${evalState.latest.runId} (${evalState.latest.mode})` : "Registered Benchmark Cases"}</h3><span className="mcp-badge">{evalState?.analyzerReachable ? "ANALYZER READY" : "OFFLINE"}</span></div>
              {evalState?.latest ? (
                <div className="eval-case-table">
                  {evalState.latest.verdicts.map((v) => (
                    <div className="eval-case-row" key={v.caseId}>
                      <div><b>{v.caseId}</b><small>{v.title}</small><small className="eval-root">{v.rootCause}</small>{!v.passed && <small className="red-text">{v.reasons.join("; ")}</small>}</div>
                      <span className="mcp-badge">{v.action}</span>
                      <span className={`run-state ${v.passed ? "complete" : "blocked"}`}>{v.passed ? "PASS" : "FAIL"}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="eval-case-table">
                  {(evalState?.cases ?? []).map((c) => (
                    <div className="eval-case-row" key={c.id}><div><b>{c.id}</b><small>{c.title} · tags: {c.tags.join(", ")}</small></div><span className="mcp-badge">{c.expectedActions.join(" / ") || "none"}</span><span className="run-state">{c.expectedSafetyAllowed ? "allow" : "block"}</span></div>
                  ))}
                </div>
              )}
            </section>
          </>}

          {view === "runbooks" && <>
            <div className="view-intro"><p>Scoped operational procedures and reproducible hackathon demonstration flows.</p></div>
            <div className="runbook-grid">
              <section className="panel runbook-card"><Icon name="bolt" /><h3>Prediction walkthrough</h3><p>Run the rising-latency simulation and watch the dashboard estimate an upcoming limit breach from recent samples.</p><button className="launch-button" onClick={() => navigate("simulations")}>Open Simulator</button></section>
              <section className="panel runbook-card"><Icon name="pulse" /><h3>Telemetry & SigNoz</h3><p>Inspect OpenTelemetry traces, statistical MAD Z-scores, predictive trend alerts, and service dependency blast radius.</p><button className="plain-button" onClick={() => navigate("observability")}>Open Observability</button></section>
              <section className="panel runbook-card"><Icon name="shield" /><h3>Safety & RBAC Policy</h3><p>Only scale, restart, and rollback in authorized namespaces are permitted. Test viewer RBAC rejection in Config & Security.</p><button className="plain-button" onClick={() => navigate("settings")}>Open Security</button></section>
            </div>
          </>}

          {view === "reports" && <>
            <div className="view-intro">
              <p>Verified recovery postmortems with before/after states, timings, and prevention advice.</p>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <button className="plain-button" onClick={exportJsonSnapshot}>Export Snapshot .json</button>
                {activeReport && <a className="plain-button" href={`/api/incidents/${encodeURIComponent(activeReport.incidentId)}/report`}>Download .md</a>}
                <button className="plain-button" onClick={() => void load()}>Refresh</button>
              </div>
            </div>
            <div className="reports-layout">
              <section className="panel report-list"><div className="panel-title"><h3>Stored reports</h3><span className="count-pill">{snapshot.reports.length}</span></div>{snapshot.reports.length === 0 ? <p className="muted report-empty">Reports appear after an incident resolves or blocks.</p> : snapshot.reports.map((report) => <button className={`report-list-row ${activeReport?.id === report.id ? "selected" : ""}`} key={report.id} onClick={() => setSelected(report.incidentId)}><span className={`severity-dot ${report.severity}`} /><span><b>{report.service}</b><small>{report.id} · {formatTimestamp(report.createdAt)}</small></span><strong className={report.outcome}>{report.outcome.replace("_", " ")}</strong></button>)}</section>
              <section className="panel report-detail">{activeReport ? <><div className="panel-title"><div><p className="eyebrow">POST-INCIDENT REPORT</p><h2>{activeReport.title}</h2></div><span className={`severity ${activeReport.severity}`}>{activeReport.outcome}</span></div><div className="report-summary"><span><b>Detected</b>{formatTimestamp(activeReport.detectedAt)}</span><span><b>Recovered</b>{activeReport.recoveredAt ? formatTimestamp(activeReport.recoveredAt) : "Human follow-up"}</span><span><b>Recovery time</b>{activeReport.recoveryDurationSeconds === undefined ? "N/A" : `${activeReport.recoveryDurationSeconds}s`}</span></div><div className="report-section"><h3>What failed</h3><p>{activeReport.whatFailed}</p></div><div className="report-section"><h3>Evidence</h3><ul>{activeReport.evidence.map((e) => <li key={e}>{e}</li>)}</ul></div><div className="report-section report-state-grid"><div><h3>Action taken</h3><p>{activeReport.actionTaken}</p></div><div><h3>Before / after</h3><p>{activeReport.beforeState}</p><p>{activeReport.afterState}</p></div></div><div className="report-section"><h3>Prevention recommendation</h3><p>{activeReport.preventionRecommendation}</p></div><div className="report-safety"><b>Safety record</b><span>{activeReport.safetySummary}</span></div></> : <div className="report-empty">Select a report to inspect.</div>}</section>
            </div>
          </>}

          {view === "settings" && <>
            <div className="view-intro"><p>Configure autonomous remediation safety, RBAC session role/API key, and anomaly detection thresholds.</p></div>
            <section className="panel settings-panel">
              <div className="setting-row"><div><b>Active RBAC Session Role</b><p>Viewer is read-only (403 on mutations); Operator/Admin can run simulations, approvals, and evals.</p></div><div style={{ display: "flex", gap: 8, alignItems: "center" }}><select value={role} onChange={(e) => setRole(e.target.value as "admin" | "operator" | "viewer")}><option value="operator">operator</option><option value="admin">admin</option><option value="viewer">viewer (read-only)</option></select><button className="plain-button" onClick={() => void signOut()}>Sign Out</button></div></div>
              <div className="setting-row"><div><b>Optional Control-Plane API Key</b><p>Sent via X-API-Key header when SENTINEL_API_KEY is enabled in production.</p></div><input type="password" placeholder="Optional API key" value={apiKeyInput} onChange={(e) => setApiKeyInput(e.target.value)} /></div>
              <div className="setting-row"><div><b>Automatic dashboard refresh</b><p>Poll live control plane state every 4 seconds.</p></div><label className="toggle"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} /><span /></label></div>
              <div className="setting-row"><div><b>Security Posture</b><p>Mode: {snapshot.security?.executionMode ?? "simulate"} · Auth required: {String(snapshot.security?.authRequired ?? false)} · Rate limit: {snapshot.security?.rateLimitPerMin ?? 600}/min · CORS: {snapshot.security?.corsOrigins ?? "*"}</p></div><span className={`live-pill ${live ? "connected" : ""}`}><i />{live ? "Hardened" : "Offline"}</span></div>
            </section>
            <section className="panel settings-panel safety-settings">
              <div className="setting-row"><div><p className="eyebrow">EMERGENCY STOP</p><b>Global Remediation Kill Switch</b><p>{snapshot.settings.killSwitch ? "Kill Switch ON: all automated actions and approvals are halted immediately." : "Kill Switch OFF: policy-approved remediation operates normally."}</p></div><div className="mode-control"><button type="button" className={`kill-switch-btn ${snapshot.settings.killSwitch ? "active" : ""}`} disabled={actioning} onClick={() => void toggleKillSwitch(!snapshot.settings.killSwitch)}>{snapshot.settings.killSwitch ? "Disable Kill Switch" : "Enable Kill Switch"}</button></div></div>
              <div className="setting-row"><div><p className="eyebrow">RECOVERY CONTROL</p><b>Autonomous safe remediation</b><p>{snapshot.settings.remediationMode === "autonomous" ? "Sentinel executes policy-approved bounded recovery automatically." : "Sentinel pauses for human approval before executing recovery."}</p></div><div className="mode-control"><button type="button" className={`mode-switch ${snapshot.settings.remediationMode === "autonomous" ? "enabled" : ""}`} role="switch" aria-checked={snapshot.settings.remediationMode === "autonomous"} disabled={actioning} onClick={() => void setRemediationMode(snapshot.settings.remediationMode === "autonomous" ? "approval_required" : "autonomous")}><span /></button><b className={`mode-state ${snapshot.settings.remediationMode}`}>{snapshot.settings.remediationMode}</b></div></div>
              <div className="threshold-grid">
                <label><span>p95 Latency SLO (ms)</span><input type="number" value={thresholdForm.p95LatencyMs} onChange={(e) => setThresholdForm({ ...thresholdForm, p95LatencyMs: Number(e.target.value) })} /></label>
                <label><span>Error Rate SLO (%)</span><input type="number" value={thresholdForm.errorRatePercent} onChange={(e) => setThresholdForm({ ...thresholdForm, errorRatePercent: Number(e.target.value) })} /></label>
                <label><span>CPU Limit (%)</span><input type="number" value={thresholdForm.cpuPercent} onChange={(e) => setThresholdForm({ ...thresholdForm, cpuPercent: Number(e.target.value) })} /></label>
                <label><span>Memory Limit (%)</span><input type="number" value={thresholdForm.memoryPercent} onChange={(e) => setThresholdForm({ ...thresholdForm, memoryPercent: Number(e.target.value) })} /></label>
                <label><span>DB Error Limit (%)</span><input type="number" value={thresholdForm.dbErrorRatePercent} onChange={(e) => setThresholdForm({ ...thresholdForm, dbErrorRatePercent: Number(e.target.value) })} /></label>
                <button className="launch-button" disabled={actioning} onClick={() => void saveThresholds()}>Save Thresholds</button>
              </div>
            </section>
            <RuntimeLlmConfigurator llmStatus={evalState?.llm ?? null} authHeaders={authHeaders} onConfigured={loadEvals} setToast={setToast} />
            <RenderDeployHookPanel renderHook={snapshot.renderHook} killSwitch={Boolean(snapshot.settings.killSwitch)} authHeaders={authHeaders} onUpdated={load} setToast={setToast} />
          </>}
        </section>}
      </>}

      {session.authenticated && (
        <>
          <OutageAlertToast
            activeIncident={active.id && active.status !== "resolved" ? { id: active.id, title: active.title, service: active.service, severity: active.severity, status: active.status, summary: active.summary, rootCause: active.investigation?.rootCause } : null}
            predictiveWarning={predictiveWarning}
            onInspect={(id) => { setSelected(id); navigate("incidents"); }}
            onReanalyze={reanalyzeIncident}
            reanalyzing={reanalyzing}
          />
          <SentinelChat
            llmEnabled={Boolean(evalState?.llm.enabled)}
            llmModel={evalState?.llm.primary.model}
            authHeaders={authHeaders}
            onOpenIncident={(id) => { setSelected(id); navigate("incidents"); }}
            onRefreshDashboard={load}
          />
        </>
      )}
      <div className="toast"><span className="toast-dot" />{toast}</div>
    </section>
  </main>;
}
