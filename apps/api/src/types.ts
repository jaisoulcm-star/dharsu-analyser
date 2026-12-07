export type Severity = "critical" | "high" | "medium" | "low";
export type IncidentStatus = "investigating" | "planned" | "awaiting_approval" | "verifying" | "resolved" | "blocked";
export type RemediationMode = "autonomous" | "approval_required";
export type UserRole = "admin" | "operator" | "viewer";

export type SimulationScenario =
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

export interface SimulationState {
  id: string;
  scenario: SimulationScenario;
  service: string;
  namespace: string;
  startedAt: string;
  active: boolean;
  severity: Severity;
  description: string;
  samplesEmitted: number;
}

export interface AnomalyAlert {
  metric: string;
  detectionType: "threshold" | "statistical-anomaly" | "predictive-ai";
  currentValue: number;
  baselineMedian: number;
  madZScore: number;
  slopePerSample: number;
  predictedBreachMinutes: number | null;
  severity: Severity;
  detail: string;
  detectedAt: string;
}

export interface DependencyEdge {
  from: string;
  to: string;
  protocol: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  actor: string;
  role: UserRole;
  action: string;
  target: string;
  namespace: string;
  outcome: "allowed" | "blocked" | "executed" | "failed" | "info";
  details: string;
  prevHash: string;
  hash: string;
}

export interface SystemLogEntry {
  id: string;
  timestamp: string;
  level: "info" | "warn" | "error";
  service: string;
  source: string;
  message: string;
}

export interface KnowledgeEntry {
  id: string;
  service: string;
  cause: string;
  action: string;
  resolutionCount: number;
  successCount: number;
  successRate: number;
  avgRecoverySeconds: number;
  lastResolvedAt: string;
  preventionAdvice: string;
}

export interface DetectionThresholds {
  p95LatencyMs: number;
  errorRatePercent: number;
  cpuPercent: number;
  memoryPercent: number;
  dbErrorRatePercent: number;
}

export interface Incident {
  id: string;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  service: string;
  environment: string;
  signal: string;
  createdAt: string;
  updatedAt: string;
  detectedAt?: string;
  detectionMethod?: "threshold" | "statistical-anomaly" | "predictive-ai" | "signoz-webhook" | "prometheus-alert" | "heartbeat" | "kubernetes-monitor" | "manual";
  detectionLatencyMs?: number;
  correlatedSignals?: string[];
  blastRadius?: {
    service: string[];
    upstreamCallers: string[];
    downstreamDependencies: string[];
    affectedServices: string[];
  };
  recoveryProgress: number;
  summary?: string;
  timeline: TimelineEvent[];
  approval?: ApprovalState;
  investigation?: Investigation;
}

export interface ApprovalState {
  mode: RemediationMode;
  status: "not_required" | "pending" | "approved" | "rejected";
  requestedAt?: string;
  decidedAt?: string;
  decidedBy?: string;
  note?: string;
}

export interface TimelineEvent {
  at: string;
  stage: "observe" | "investigate" | "plan" | "validate" | "execute" | "verify" | "report";
  message: string;
  state: "complete" | "active" | "queued" | "blocked";
}

export interface DiagnosisCandidate {
  cause: string;
  summary: string;
  confidence: number;
  prior: number;
  evidenceStrength: number;
  recommendedAction: string;
  evidence: string[];
}

export interface EvidenceRecord {
  id: string;
  kind: string;
  source: string;
  query: string;
  result: string;
  ts: string;
}

export interface DiagnosisDetails {
  incidentSummary?: string;
  probableRootCause?: string;
  rootCause: string;
  supportingEvidence?: string[];
  evidence?: EvidenceRecord[];
  evidenceIds?: string[];
  unsupportedClaims?: string[];
  critique?: string | null;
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
  tokenUsage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostUsd?: number;
  };
  latencyMs: number;
  fellBackFrom?: string | null;
  fallbackReason?: string | null;
}

export interface Investigation {
  rootCause: string;
  confidence: number;
  evidence: string[];
  evidenceItems?: Array<{ id: string; kind: string; source: string; query: string; observed: string }>;
  critiqueNote?: string;
  sanitization?: { redactedCount: number; blockedCount: number; suspiciousMarker?: boolean; blockedSamples?: string[] };
  telemetry: {
    errorRate: number;
    p95LatencyMs: number;
    cpuPercent: number;
    memoryPercent?: number;
    dbErrorRate?: number;
    rps?: number;
    traceCount: number;
    source: "sentinel-live" | "unavailable";
    kubernetes: Record<string, unknown>;
  };
  anomalies?: AnomalyAlert[];
  blastRadius?: {
    service: string[];
    upstreamCallers: string[];
    downstreamDependencies: string[];
    affectedServices: string[];
  };
  diagnosis?: DiagnosisDetails;
  plan: {
    action: "scale" | "restart" | "rollback" | "none";
    target: string;
    rationale: string;
    estimatedSuccess: number;
    replicas: number | null;
  };
  safety: { allowed: boolean; reasons: string[] };
  execution: { mode: "simulate" | "live" | "sandbox" | "approval_required" | "blocked"; success: boolean; outcome: string };
  verification: { healthy: boolean; simulated: boolean; details: string[]; afterHealth?: Record<string, unknown> };
  recoveryTiming?: {
    initiatedAt: string;
    completedAt: string;
    durationMs: number;
    totalWorkflowMs: number;
  };
  beforeHealth?: Record<string, unknown>;
  afterHealth?: Record<string, unknown>;
  attempts?: Array<{
    attempt: number;
    action: string;
    execution: Record<string, unknown>;
    verification: Record<string, unknown>;
  }>;
  agents?: Array<{
    agent: string;
    status: string;
    durationMs: number;
    summary: string;
  }>;
  observability?: {
    prometheus?: { available: boolean; detail: string; metrics: Record<string, number> };
    loki?: { available: boolean; detail: string; logCount: number; sampleLogs: string[] };
    tempo?: { available: boolean; detail: string; traceIds: string[]; errorTraces: Array<Record<string, unknown>> };
  } | null;
  report: string;
  escalation: { required: boolean; delivered: boolean; channels: string[]; details: string[] };
}

export interface DashboardSnapshot {
  generatedAt: string;
  services: ServiceHealth[];
  telemetry: TelemetryDashboard;
  incidents: Incident[];
  reports: PostIncidentReport[];
  settings: SentinelSettings;
  simulations: SimulationState[];
  auditLog: AuditEntry[];
  auditIntegrity: { valid: boolean; checkedCount: number };
  logs: SystemLogEntry[];
  knowledgeBase: KnowledgeEntry[];
  dependencyMap: {
    nodes: string[];
    edges: DependencyEdge[];
  };
  thresholds: DetectionThresholds;
  probeTargets?: ProbeTarget[];
  renderHook?: RenderHookStatus;
  kubernetes?: KubernetesOverview;
  security: {
    authRequired: boolean;
    killSwitch?: boolean;
    executionMode: string;
    allowedNamespaces: string[];
    rateLimitPerMin: number;
    corsOrigins: string;
  };
  metricsSummary: {
    totalServices: number;
    healthyServices: number;
    unhealthyServices: number;
    activeIncidents: number;
    criticalIncidents: number;
    mttdSeconds: number;
    mttrSeconds: number;
    recoverySuccessRate: number;
    activeSimulations: number;
  };
  activeAlerts: number;
  mttrMinutes: number;
  tracesAnalyzed: number;
}

export interface SentinelSettings {
  remediationMode: RemediationMode;
  killSwitch?: boolean;
  allowedActions: Array<"scale" | "restart" | "rollback">;
  allowedNamespaces: string[];
  verificationRequired: boolean;
  escalationOnFailure: boolean;
  analyzerUrl?: string;
  updatedAt: string;
}

export interface ProbeTarget {
  id: string;
  name: string;
  url: string;
  namespace: string;
  enabled: boolean;
  lastCheckedAt?: string;
  lastStatus?: number;
  lastLatencyMs?: number;
  lastError?: string | null;
}

export interface RenderHookStatus {
  configured: boolean;
  serviceId: string | null;
  maskedUrl: string | null;
  source: "env" | "runtime" | "none";
  lastTestAt?: string;
  lastStatus?: number;
  lastOutcome?: "triggered" | "dry_run" | "failed" | "blocked";
  lastMessage?: string;
}

export interface PostIncidentReport {
  id: string;
  incidentId: string;
  createdAt: string;
  outcome: "recovered" | "blocked" | "awaiting_review";
  title: string;
  service: string;
  severity: Severity;
  whatFailed: string;
  evidence: string[];
  actionTaken: string;
  beforeState: string;
  afterState: string;
  detectedAt: string;
  recoveredAt?: string;
  recoveryDurationSeconds?: number;
  preventionRecommendation: string;
  safetySummary: string;
}

export interface TelemetryPoint {
  at: string;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  ratePerSecond: number;
  errorRate: number;
  apdex: number;
}

export interface OperationMetric {
  name: string;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  calls: number;
  errorRate: number;
}

export interface TelemetryDashboard {
  windowMinutes: number;
  points: TelemetryPoint[];
  operations: OperationMetric[];
}

export interface ServiceHealth {
  name: string;
  namespace: string;
  health: "healthy" | "degraded" | "critical";
  latency: number;
  errorRate: number;
  cpuPercent: number;
  memoryPercent: number;
  dbErrorRate: number;
  rps: number;
  requestCount: number;
  lastSeen: string;
  simulationActive?: boolean;
  activeScenario?: SimulationScenario;
  anomalies?: AnomalyAlert[];
}

export interface KubernetesNodeInfo {
  name: string;
  ready: boolean;
  status: string;
  pressureConditions: string[];
  kubeletVersion: string;
  osImage: string;
  architecture: string;
  cpuAllocatable: string;
  memoryAllocatable: string;
}

export interface KubernetesDeploymentInfo {
  name: string;
  namespace: string;
  desiredReplicas: number;
  readyReplicas: number;
  availableReplicas: number;
  updatedReplicas: number;
  healthy: boolean;
  issue: string | null;
  policyName: string | null;
  allowedActions: string[];
}

export interface KubernetesPodInfo {
  name: string;
  namespace: string;
  service: string;
  phase: string;
  ready: boolean;
  restarts: number;
  reason: string;
  nodeName: string;
  createdAt: string;
  healthy: boolean;
}

export interface KubernetesServiceInfo {
  name: string;
  namespace: string;
  type: string;
  clusterIP: string;
  ports: string[];
  readyEndpoints: number;
  healthy: boolean;
}

export interface KubernetesFinding {
  kind: string;
  namespace: string;
  name: string;
  service: string;
  severity: Severity;
  reason: string;
  signal: string;
}

export interface PrometheusAlertRecord {
  id: string;
  fingerprint: string;
  alertname: string;
  status: "firing" | "resolved";
  severity: Severity;
  service: string;
  namespace: string;
  summary: string;
  description: string;
  startsAt: string;
  endsAt?: string;
  receivedAt: string;
  incidentId?: string | null;
}

export interface KubernetesOverview {
  enabled: boolean;
  connected: boolean;
  context: string | null;
  serverVersion: string | null;
  checkedAt: string;
  error: string | null;
  nodes: KubernetesNodeInfo[];
  namespaces: Array<{ name: string; status: string; createdAt: string }>;
  deployments: KubernetesDeploymentInfo[];
  pods: KubernetesPodInfo[];
  services: KubernetesServiceInfo[];
  policies: Array<{ name: string; namespace: string; deployment: string; allowedActions: string[]; minReplicas?: number | null; maxReplicas?: number | null }>;
  summary: {
    nodesReady: number;
    nodesTotal: number;
    namespacesTotal: number;
    deploymentsHealthy: number;
    deploymentsTotal: number;
    podsRunning: number;
    podsUnhealthy: number;
    servicesTotal: number;
    unhealthyFindings: KubernetesFinding[];
  };
}
