import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import { z } from "zod";
import { IncidentStore, makeTimelineEvent } from "./store.js";
import {
  activeTraceContextFields,
  agentRuns,
  incidentsCreated,
  injectTraceHeaders,
  recordApiHttpMetric,
  remediationDuration,
  renderApiPrometheusMetrics,
  tracer
} from "./telemetry.js";
import {
  getObservabilityMetrics,
  getObservabilityStatus,
  getTempoTraceById,
  lokiQuerySchema,
  prometheusQuerySchema,
  queryLokiLogs,
  queryPrometheus,
  queryTempoTraces,
  resolveObservabilityConfig,
  tempoSearchSchema
} from "./observability.js";
import { PostgresPersistence } from "./persistence.js";
import { buildPostIncidentReport } from "./postmortem.js";
import {
  AuthAttemptTracker,
  AuditLogChain,
  RateLimiter,
  authorizeRequest,
  configuredUsers,
  extractRoleAndAuth,
  findApiKeyRole,
  isAuthRequired,
  parseCookies,
  resolveCorsOrigin,
  revokeSessionToken,
  signSessionToken,
  verifyPassword
} from "./security.js";
import { SIMULATION_PROFILES, SimulationManager } from "./simulations.js";
import type { Incident, Investigation, KubernetesOverview, PrometheusAlertRecord, RemediationMode, Severity, SimulationScenario } from "./types.js";
import { WorkflowQueue } from "./queue.js";

const severitySchema = z.enum(["critical", "high", "medium", "low"]);
const createIncidentSchema = z.object({
  title: z.string().min(4).max(200),
  severity: severitySchema.default("high"),
  service: z.string().min(2).max(100),
  environment: z.string().min(2).max(50).default("demo"),
  signal: z.string().min(3).max(1000)
});
const telemetryIngestSchema = z.object({
  service: z.string().min(2).max(100),
  namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).default("demo"),
  latencyMs: z.number().finite().min(0).max(60_000),
  success: z.boolean(),
  status: z.number().int().min(100).max(599).default(200),
  kind: z.enum(["request", "heartbeat"]).default("request"),
  cpuPercent: z.number().finite().min(0).max(100).optional(),
  memoryPercent: z.number().finite().min(0).max(100).optional(),
  dbErrorRate: z.number().finite().min(0).max(100).optional(),
  rps: z.number().finite().min(0).max(100_000).optional(),
  logLine: z.string().max(600).optional(),
  source: z.string().max(100).optional()
});
const remediationModeSchema = z.object({ remediationMode: z.enum(["autonomous", "approval_required"]) });
const approvalSchema = z.object({ operator: z.string().trim().min(2).max(80).default("SRE Operator"), note: z.string().trim().max(500).optional() });
const evalRunSchema = z.object({
  mode: z.enum(["deterministic", "genai", "compare"]).default("deterministic"),
  cases: z.string().max(500).optional(),
  use_judge: z.boolean().default(false),
  judge_model: z.string().max(120).optional()
});
const benchmarkSchema = z.object({
  total_requests: z.number().int().min(10).max(500).default(100),
  concurrency: z.number().int().min(1).max(50).default(20),
  endpoint: z.string().default("/health")
});
const simulationStartSchema = z.object({
  scenario: z.enum([
    "app_crash",
    "container_crash",
    "k8s_pod_failure",
    "high_cpu",
    "high_memory",
    "high_latency",
    "http_5xx",
    "db_connection_failure",
    "heartbeat_loss",
    "traffic_overload"
  ]),
  service: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).default("driver-service"),
  namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).default("demo")
});
const simulationServiceSchema = z.object({
  service: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).optional(),
  action: z.string().optional(),
  incidentId: z.string().optional()
});
const thresholdsSchema = z.object({
  p95LatencyMs: z.number().min(50).max(60_000).optional(),
  errorRatePercent: z.number().min(0.1).max(100).optional(),
  cpuPercent: z.number().min(10).max(100).optional(),
  memoryPercent: z.number().min(10).max(100).optional(),
  dbErrorRatePercent: z.number().min(0.1).max(100).optional()
});
const loginSchema = z.object({
  username: z.string().trim().min(1).max(80).optional(),
  password: z.string().min(1).max(200).optional(),
  apiKey: z.string().trim().min(1).max(256).optional(),
  role: z.enum(["admin", "operator", "viewer"]).optional()
});

const analyzerUrl = () => process.env.ANALYZER_URL ?? "http://localhost:8001";
const heartbeatStartupGraceMs = Number(process.env.SENTINEL_HEARTBEAT_STARTUP_GRACE_MS ?? 30_000);
const approvalTtlMs = Math.max(60_000, Number(process.env.SENTINEL_APPROVAL_TTL_MINUTES ?? 60) * 60_000);

export async function buildApp(options: { onIncidentUpdate?: (incident: Incident) => void } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: 256 * 1024,
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers['x-api-key']", "req.headers.cookie"],
      mixin: () => activeTraceContextFields()
    }
  });
  const persistence = new PostgresPersistence();
  const persistenceReady = await persistence.start();
  const auditChain = new AuditLogChain((entry) => persistence.saveAuditEntry(entry));
  const rateLimiter = new RateLimiter();
  const authAttempts = new AuthAttemptTracker();
  const store = new IncidentStore({
    onIncident: (incident) => persistence.saveIncident(incident),
    onTelemetry: (sample) => persistence.saveTelemetry(sample),
    onReport: (report) => persistence.saveReport(report),
    onSettings: (settings) => persistence.saveSettings(settings)
  });
  if (persistenceReady) {
    const loaded = await persistence.load(30 * 60_000);
    store.hydrate(loaded);
    if (loaded.auditLogs.length > 0) auditChain.hydrate(loaded.auditLogs);
  }
  app.log.info({ persistence: persistenceReady ? "postgres" : "memory-fallback" }, "Sentinel state store initialized");
  const publish = (incident: Incident) => options.onIncidentUpdate?.(incident);

  let queue: WorkflowQueue;

  const processTelemetryAndMaybeAlert = async (sample: z.infer<typeof telemetryIngestSchema>) => {
    const startedDetect = performance.now();
    const health = store.ingestTelemetry(sample);
    closeRecoveredIncidents(sample.service, health, sample.kind);
    let autoIncident: Incident | undefined;
    if (store.shouldCreateAutoIncident(health)) {
      const anomaly = health.anomalies?.[0];
      const method = anomaly?.detectionType ?? "threshold";
      autoIncident = store.create({
        title: `${health.name} ${anomaly ? anomaly.detectionType : "SLO"} breached from live telemetry`,
        severity: anomaly?.severity ?? "critical",
        service: health.name,
        environment: store.serviceNamespace(health.name),
        signal: anomaly?.detail ?? `p95=${health.latency}ms; errorRate=${health.errorRate}%; cpu=${health.cpuPercent}%; mem=${health.memoryPercent}%; dbErr=${health.dbErrorRate}%; samples=${health.requestCount}`,
        detectionMethod: method,
        detectionLatencyMs: Math.max(1, Math.round(performance.now() - startedDetect))
      });
      incidentsCreated.add(1, { "sentinel.incident.severity": autoIncident.severity, "sentinel.source": "ride-live-telemetry" });
      auditChain.append({
        actor: "anomaly-detector",
        role: "admin",
        action: "incident.auto_create",
        target: health.name,
        namespace: sample.namespace,
        outcome: "info",
        details: `Auto-detected (${method}): ${autoIncident.signal}`
      });
      publish(autoIncident);
      await queue.dispatch(autoIncident);
    }
    return { health, autoIncident };
  };

  const simulations = new SimulationManager({
    onEmitSample: async (sample) => {
      await processTelemetryAndMaybeAlert({ ...sample, source: "failure-simulator" });
    },
    onMarkHeartbeatStale: (service, namespace) => {
      store.markHeartbeatStale(service, namespace);
    },
    onResetWindow: (service) => {
      store.resetTelemetryWindow(service);
    }
  });

  store.setDashboardExtrasProvider(() => ({
    simulations: simulations.list(),
    auditLog: auditChain.list(),
    auditIntegrity: auditChain.verifyIntegrity(),
    security: {
      authRequired: isAuthRequired(),
      executionMode: process.env.EXECUTION_MODE ?? "simulate",
      allowedNamespaces: store.getSettings().allowedNamespaces,
      rateLimitPerMin: rateLimiter.limit(),
      corsOrigins: process.env.SENTINEL_CORS_ORIGINS ?? "*"
    }
  }));

  const analyze = async (incident: Incident): Promise<void> => {
    const started = performance.now();
    agentRuns.add(1, { "sentinel.agent.stage": "workflow", "sentinel.incident.severity": incident.severity });
    await tracer.startActiveSpan("sentinel.agent.workflow", {
      attributes: {
        "sentinel.incident.id": incident.id,
        "sentinel.incident.service": incident.service,
        "sentinel.incident.severity": incident.severity
      }
    }, async (span) => {
      try {
        store.addTimeline(incident.id, makeTimelineEvent("investigate", "Root-cause agent querying SigNoz MCP & Gemini AI", "active"));
        const active = store.get(incident.id)!;
        publish(active);
        const approvalRequired = store.getSettings().remediationMode === "approval_required" && active.approval?.status !== "approved";
        const simActive = Boolean(simulations.isActive(incident.service)) && incident.detectionMethod !== "kubernetes-monitor";
        const headers: Record<string, string> = injectTraceHeaders({ "content-type": "application/json", "x-request-id": incident.id });
        if (process.env.SENTINEL_ANALYZER_API_KEY) headers["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;

        const response = await fetch(`${analyzerUrl()}/investigate`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            incident_id: incident.id,
            service: incident.service,
            namespace: incident.environment,
            severity: incident.severity,
            signal: incident.signal,
            approval_required: approvalRequired,
            simulation_active: simActive
          }),
          signal: AbortSignal.timeout(Number(process.env.ANALYZER_TIMEOUT_MS ?? 120_000))
        });
        if (!response.ok) throw new Error(`Analyzer returned ${response.status}`);
        const investigation = await response.json() as Investigation;
        const verified = investigation.verification.healthy;
        const simulated = investigation.verification.simulated;
        const needsHuman = investigation.escalation.required;
        const awaitingApproval = investigation.execution.mode === "approval_required";
        const status = awaitingApproval ? "awaiting_approval" : verified ? "resolved" : needsHuman || !investigation.safety.allowed ? "blocked" : "verifying";
        const progress = verified ? 100 : awaitingApproval ? 55 : simulated ? 82 : needsHuman ? 45 : 65;
        const updated = store.update(incident.id, {
          status,
          recoveryProgress: progress,
          summary: investigation.rootCause,
          investigation
        })!;
        const diagMode = investigation.diagnosis?.mode?.toUpperCase() ?? "DETERMINISTIC";
        updated.timeline = [
          ...updated.timeline.filter((event) => event.stage !== "investigate"),
          makeTimelineEvent("investigate", `[${diagMode}] Confidence ${Math.round(investigation.confidence * 100)}% — ${investigation.rootCause.slice(0, 120)}`),
          makeTimelineEvent("plan", `${investigation.plan.action}: ${investigation.plan.rationale}`),
          makeTimelineEvent("validate", investigation.safety.allowed ? "Safety policy accepted remediation" : investigation.safety.reasons.join("; "), investigation.safety.allowed ? "complete" : "blocked"),
          makeTimelineEvent("execute", investigation.execution.outcome, investigation.execution.success ? "complete" : "blocked"),
          makeTimelineEvent("verify", investigation.verification.details.join(" · "), verified ? "complete" : "active"),
          makeTimelineEvent("report", "AI postmortem generated", verified ? "complete" : "queued")
        ];
        if (awaitingApproval) {
          const executeEvent = updated.timeline.find((event) => event.stage === "execute");
          const verifyEvent = updated.timeline.find((event) => event.stage === "verify");
          const reportEvent = updated.timeline.find((event) => event.stage === "report");
          if (executeEvent) executeEvent.state = "queued";
          if (verifyEvent) verifyEvent.state = "queued";
          if (reportEvent) {
            reportEvent.message = "Post-incident report will be created after approval and verification";
            reportEvent.state = "queued";
          }
        }
        if (needsHuman) {
          const verificationEvent = updated.timeline.find((event) => event.stage === "verify");
          const reportEvent = updated.timeline.find((event) => event.stage === "report");
          if (verificationEvent) verificationEvent.state = "blocked";
          if (reportEvent) {
            reportEvent.message = `Human escalation: ${investigation.escalation.details.join(" / ")}`;
            reportEvent.state = "blocked";
          }
        } else if (simulated) {
          const reportEvent = updated.timeline.find((event) => event.stage === "report");
          if (reportEvent) reportEvent.message = "Simulation completed; live recovery verification is still required";
        }
        const completed = store.update(incident.id, { timeline: updated.timeline })!;
        if (completed.status === "resolved" || completed.status === "blocked") {
          store.saveReport(buildPostIncidentReport(completed));
          store.recordKnowledge(completed);
        }
        auditChain.append({
          actor: `analyzer:${diagMode}`,
          role: "admin",
          action: `recovery.${investigation.plan.action}`,
          target: incident.service,
          namespace: incident.environment,
          outcome: verified ? "executed" : investigation.safety.allowed ? "info" : "blocked",
          details: `${investigation.execution.outcome} (verified=${verified})`
        });
        publish(completed);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown analyzer error";
        const failed = store.update(incident.id, { status: "blocked", recoveryProgress: 25, summary: `Workflow blocked: ${message}` })!;
        store.addTimeline(incident.id, makeTimelineEvent("investigate", `Workflow blocked: ${message}`, "blocked"));
        store.saveReport(buildPostIncidentReport(store.get(incident.id)!));
        publish(failed);
        span.recordException(error as Error);
        span.setStatus({ code: 2, message });
      } finally {
        remediationDuration.record(performance.now() - started, { "sentinel.incident.id": incident.id });
        span.end();
      }
    });
  };

  queue = new WorkflowQueue(analyze);

  for (const existing of store.list()) {
    if (existing.status === "investigating") {
      void queue.dispatch(existing);
    }
  }

  const closeRecoveredIncidents = (
    service: string,
    health: { health: string; latency: number; errorRate: number; requestCount: number },
    signalKind: "request" | "heartbeat"
  ): void => {
    if (health.health !== "healthy") return;
    for (const incident of store.list()) {
      const investigation = incident.investigation;
      if (
        incident.service !== service ||
        incident.status !== "blocked" ||
        !investigation ||
        !investigation.safety.allowed ||
        (investigation.execution.mode !== "live" && investigation.execution.mode !== "sandbox") ||
        !investigation.execution.success
      ) continue;

      const infrastructureRecovery =
        /zero desired replicas|zero replicas|scaled.*0|available replicas|CrashLoopBackOff/i.test(investigation.rootCause) ||
        investigation.beforeHealth?.desiredReplicas === 0;
      if (signalKind === "heartbeat" && !infrastructureRecovery) continue;

      const telemetryDetail = signalKind === "heartbeat" && health.requestCount === 0
        ? "Kubernetes rollout and a fresh service heartbeat verified recovery after customer traffic stopped."
        : `Fresh live telemetry verified recovery: healthy; p95 ${health.latency} ms; error rate ${health.errorRate}% across ${health.requestCount} requests.`;
      const verification = {
        ...investigation.verification,
        healthy: true,
        simulated: false,
        details: [...investigation.verification.details, telemetryDetail]
      };
      const timeline = incident.timeline.map((event) => event.stage === "verify"
        ? { ...event, state: "complete" as const, message: verification.details.join(" · ") }
        : event.stage === "report"
          ? { ...event, state: "complete" as const, message: "AI postmortem generated after fresh telemetry verified recovery" }
          : event
      );
      const resolved = store.update(incident.id, {
        status: "resolved",
        recoveryProgress: 100,
        investigation: {
          ...investigation,
          verification,
          escalation: {
            required: false,
            delivered: false,
            channels: [],
            details: ["Recovery verified by fresh live telemetry after the rollout."]
          },
          report: `Incident ${incident.id}: ${investigation.rootCause}. Sentinel selected ${investigation.plan.action} for ${service}; policy=approved and ${signalKind === "heartbeat" ? "the recovered service heartbeat" : "fresh live telemetry"} verified recovery.`
        },
        timeline
      })!;
      store.saveReport(buildPostIncidentReport(resolved));
      store.recordKnowledge(resolved);
      publish(resolved);
    }
  };

  const heartbeatMonitorStartedAt = Date.now();
  const heartbeatWatchdog = setInterval(() => {
    const activeHeartbeatLosses = simulations.list().filter((s) => s.active && s.scenario === "heartbeat_loss");
    if (Date.now() - heartbeatMonitorStartedAt < heartbeatStartupGraceMs && activeHeartbeatLosses.length === 0) return;
    for (const health of store.staleServices()) {
      const hasUnresolvedIncident = store.list().some((incident) => incident.service === health.name && incident.status !== "resolved");
      if (hasUnresolvedIncident) continue;
      const incident = store.create({
        title: `${health.name} heartbeat missing`,
        severity: "critical",
        service: health.name,
        environment: health.namespace,
        signal: `No service heartbeat since ${health.lastSeen}`,
        detectionMethod: "heartbeat",
        detectionLatencyMs: 25
      });
      incidentsCreated.add(1, { "sentinel.incident.severity": "critical", "sentinel.source": "service-heartbeat" });
      publish(incident);
      void queue.dispatch(incident);
    }
  }, 2_000);
  heartbeatWatchdog.unref();

  let k8sPollInFlight = false;
  const pollKubernetes = async (): Promise<KubernetesOverview> => {
    if (k8sPollInFlight && store.getKubernetesOverview()) return store.getKubernetesOverview()!;
    k8sPollInFlight = true;
    try {
      const ns = store.getSettings().allowedNamespaces.join(",");
      const k8sHeaders: Record<string, string> = injectTraceHeaders({});
      if (process.env.SENTINEL_ANALYZER_API_KEY) k8sHeaders["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;
      const response = await fetch(`${analyzerUrl()}/k8s/overview?namespaces=${encodeURIComponent(ns)}`, {
        headers: k8sHeaders,
        signal: AbortSignal.timeout(8_000)
      });
      if (!response.ok) throw new Error(`Analyzer /k8s/overview returned ${response.status}`);
      const overview = await response.json() as KubernetesOverview;
      store.setKubernetesOverview(overview);

      if (overview.enabled && overview.connected) {
        for (const finding of overview.summary.unhealthyFindings) {
          if (finding.kind !== "Deployment" && finding.kind !== "Pod") continue;
          if (!store.shouldCreateK8sAutoIncident(finding)) continue;
          const incident = store.create({
            title: `${finding.service} Kubernetes ${finding.reason}`,
            severity: finding.severity,
            service: finding.service || finding.name,
            environment: finding.namespace,
            signal: finding.signal,
            detectionMethod: "kubernetes-monitor",
            detectionLatencyMs: 25
          });
          incidentsCreated.add(1, { "sentinel.incident.severity": incident.severity, "sentinel.source": "kubernetes-monitor" });
          store.appendLog({
            level: "error",
            service: incident.service,
            source: "kubernetes-monitor",
            message: finding.signal
          });
          auditChain.append({
            actor: "kubernetes-monitor",
            role: "admin",
            action: "incident.k8s_auto_create",
            target: incident.service,
            namespace: incident.environment,
            outcome: "info",
            details: finding.signal
          });
          publish(incident);
          void queue.dispatch(incident);
        }
      }
      return overview;
    } catch (error) {
      const offline: KubernetesOverview = {
        enabled: process.env.KUBECTL_ENABLED === "true",
        connected: false,
        context: null,
        serverVersion: null,
        checkedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : "Kubernetes monitor unavailable",
        nodes: [],
        namespaces: [],
        deployments: [],
        pods: [],
        services: [],
        policies: [],
        summary: { nodesReady: 0, nodesTotal: 0, namespacesTotal: 0, deploymentsHealthy: 0, deploymentsTotal: 0, podsRunning: 0, podsUnhealthy: 0, servicesTotal: 0, unhealthyFindings: [] }
      };
      store.setKubernetesOverview(offline);
      return offline;
    } finally {
      k8sPollInFlight = false;
    }
  };

  const k8sPollEnabled = process.env.SENTINEL_K8S_POLL_DISABLED !== "true" && process.env.KUBECTL_ENABLED === "true";
  const k8sPollMs = Math.max(3_000, Number(process.env.SENTINEL_K8S_POLL_MS ?? 6_000));
  if (k8sPollEnabled) void pollKubernetes();
  const k8sWatcher = setInterval(() => {
    if (!k8sPollEnabled) return;
    void pollKubernetes();
  }, k8sPollMs);
  k8sWatcher.unref();

  app.addHook("onRequest", async (request, reply) => {
    (request as unknown as { __startPerf?: number }).__startPerf = performance.now();
    if (request.url === "/health" || request.url === "/metrics") return;
    if (!rateLimiter.allow(request.ip)) {
      return reply.code(429).send({ error: "Rate limit exceeded; slow down requests" });
    }
  });

  app.addHook("onResponse", async (request, reply) => {
    const started = (request as unknown as { __startPerf?: number }).__startPerf ?? performance.now();
    const route = request.routeOptions?.url || request.url.split("?")[0];
    if (route !== "/metrics") {
      recordApiHttpMetric(route, request.method, reply.statusCode, performance.now() - started);
    }
  });

  app.addHook("onClose", async () => {
    clearInterval(heartbeatWatchdog);
    clearInterval(k8sWatcher);
    simulations.stopAll();
    await queue.close();
    await persistence.close();
  });
  await app.register(cors, { origin: resolveCorsOrigin(), credentials: true });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"]
      }
    }
  });

  app.get("/health", async () => ({ status: "ok", service: "sentinel-api", analyzer: analyzerUrl(), persistence: persistenceReady ? "postgres" : "memory-fallback" }));

  app.get("/api/auth/session", async (request) => {
    const identity = extractRoleAndAuth(request);
    return {
      authRequired: isAuthRequired(),
      authenticated: identity.authenticated,
      role: identity.role,
      actor: identity.actor,
      method: identity.method
    };
  });

  app.post("/api/auth/login", async (request, reply) => {
    const lockKey = `${request.ip}`;
    const lock = authAttempts.isLocked(lockKey);
    if (lock.locked) {
      return reply
        .header("retry-after", String(lock.retryAfterSeconds))
        .code(429)
        .send({ error: `Too many failed login attempts. Retry in ${lock.retryAfterSeconds}s` });
    }
    const parsed = loginSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid login payload" });
    }
    const { username, password, apiKey, role: requestedRole } = parsed.data;
    let resolvedRole: "admin" | "operator" | "viewer" | null = null;
    let resolvedActor = username || "operator-session";

    if (apiKey) {
      resolvedRole = findApiKeyRole(apiKey);
      if (resolvedRole) resolvedActor = `${resolvedRole}-key`;
    } else if (username && password) {
      const user = configuredUsers().get(username);
      if (user && verifyPassword(password, user.passwordHash)) {
        resolvedRole = user.role;
        resolvedActor = username;
      }
    } else if (!isAuthRequired()) {
      resolvedRole = requestedRole ?? "operator";
      resolvedActor = username || `${resolvedRole}-session`;
    }

    if (!resolvedRole) {
      authAttempts.recordFailure(lockKey);
      auditChain.append({
        actor: username || "unknown",
        role: "viewer",
        action: "auth.login_failed",
        target: "control-plane",
        outcome: "blocked",
        details: `Invalid login attempt from ${request.ip}`
      });
      return reply.code(401).send({ error: "Invalid credentials" });
    }

    authAttempts.clear(lockKey);
    const { token, expiresAt } = signSessionToken(resolvedActor, resolvedRole);
    const secureFlag = request.protocol === "https" ? "; Secure" : "";
    reply.header("set-cookie", [
      `sentinel_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=28800${secureFlag}`,
      `sentinel_logged_out=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secureFlag}`
    ]);
    auditChain.append({
      actor: resolvedActor,
      role: resolvedRole,
      action: "auth.login",
      target: "control-plane",
      outcome: "allowed",
      details: `Authenticated session started (expires ${expiresAt})`
    });
    return { authenticated: true, role: resolvedRole, actor: resolvedActor, expiresAt };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const cookies = parseCookies(request.headers.cookie);
    const identity = extractRoleAndAuth(request);
    revokeSessionToken(cookies.sentinel_session);
    const secureFlag = request.protocol === "https" ? "; Secure" : "";
    reply.header("set-cookie", [
      `sentinel_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secureFlag}`,
      `sentinel_logged_out=1; HttpOnly; Path=/; SameSite=Lax; Max-Age=28800${secureFlag}`
    ]);
    if (identity.authenticated) {
      auditChain.append({
        actor: identity.actor,
        role: identity.role,
        action: "auth.logout",
        target: "control-plane",
        outcome: "info",
        details: "Session closed"
      });
    }
    return { authenticated: false };
  });

  app.get("/metrics", async (_request, reply) => {
    const snap = store.dashboard();
    const incidentsByStatus: Record<string, number> = {
      investigating: 0,
      planned: 0,
      awaiting_approval: 0,
      verifying: 0,
      resolved: 0,
      blocked: 0
    };
    const incidentsBySeverity: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const inc of snap.incidents) {
      incidentsByStatus[inc.status] = (incidentsByStatus[inc.status] ?? 0) + 1;
      if (inc.status !== "resolved") {
        incidentsBySeverity[inc.severity] = (incidentsBySeverity[inc.severity] ?? 0) + 1;
      }
    }
    const healthyCount = snap.services.filter((s) => s.health === "healthy").length;
    return reply
      .header("content-type", "text/plain; version=0.0.4; charset=utf-8")
      .send(
        renderApiPrometheusMetrics({
          incidentsByStatus,
          incidentsBySeverity,
          incidentsCreatedTotal: snap.incidents.length,
          servicesTotal: snap.services.length,
          servicesHealthy: healthyCount,
          servicesDegraded: Math.max(0, snap.services.length - healthyCount)
        })
      );
  });

  app.get("/api/dashboard", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.dashboard();
  });
  app.get("/api/k8s/status", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return pollKubernetes();
  });
  app.get("/api/settings", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.getSettings();
  });
  app.get("/api/settings/thresholds", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.getThresholds();
  });

  app.patch("/api/settings/thresholds", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = thresholdsSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid threshold configuration" });
    const updated = store.setThresholds(parsed.data);
    auditChain.append({
      actor: auth.actor,
      role: auth.role,
      action: "settings.thresholds",
      target: "detection-thresholds",
      outcome: "allowed",
      details: JSON.stringify(updated)
    });
    return updated;
  });

  app.patch("/api/settings/remediation-mode", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = remediationModeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid remediation mode" });
    const updated = store.setRemediationMode(parsed.data.remediationMode as RemediationMode);
    auditChain.append({
      actor: auth.actor,
      role: auth.role,
      action: "settings.remediation_mode",
      target: "control-plane",
      outcome: "allowed",
      details: `Changed mode to ${parsed.data.remediationMode}`
    });
    return updated;
  });

  app.get("/api/telemetry/services/:service", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const serviceName = (request.params as { service: string }).service;
    const service = store.serviceHealth(serviceName);
    if (!service) return reply.code(404).send({ error: "No recent telemetry for service" });
    return {
      ...service,
      ...store.serviceContext(serviceName),
      simulationActive: Boolean(simulations.isActive(serviceName))
    };
  });

  app.get("/api/incidents", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.list();
  });
  app.get("/api/incidents/:id", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const incident = store.get((request.params as { id: string }).id);
    return incident ?? reply.code(404).send({ error: "Incident not found" });
  });
  app.get("/api/reports", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.listReports();
  });
  app.get("/api/reports/:incidentId", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const report = store.getReport((request.params as { incidentId: string }).incidentId);
    return report ?? reply.code(404).send({ error: "No post-incident report found" });
  });

  app.get("/api/audit", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return { integrity: auditChain.verifyIntegrity(), entries: auditChain.list() };
  });
  app.get("/api/audit/verify", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return auditChain.verifyIntegrity();
  });
  app.get("/api/logs", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.listLogs(100);
  });
  app.get("/api/knowledge", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.listKnowledge();
  });
  app.get("/api/topology", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return store.dashboard().dependencyMap;
  });

  app.get("/api/simulations", async () => ({
    profiles: Object.values(SIMULATION_PROFILES).map((p) => ({
      scenario: p.scenario,
      label: p.label,
      severity: p.severity,
      description: p.description
    })),
    active: simulations.list()
  }));

  app.post("/api/simulations/start", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = simulationStartSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid simulation parameters", details: parsed.error.flatten() });
    const allowedNamespaces = store.getSettings().allowedNamespaces;
    const forbiddenNamespaces = new Set(["default", "kube-system", "kube-public", "kube-node-lease", "sentinel-system", "production", "prod"]);
    if (forbiddenNamespaces.has(parsed.data.namespace) || !allowedNamespaces.includes(parsed.data.namespace)) {
      auditChain.append({
        actor: auth.actor,
        role: auth.role,
        action: `simulation.start.${parsed.data.scenario}`,
        target: parsed.data.service,
        namespace: parsed.data.namespace,
        outcome: "blocked",
        details: `Namespace '${parsed.data.namespace}' is not authorized for failure simulation`
      });
      return reply.code(403).send({ error: `Simulations are forbidden in namespace '${parsed.data.namespace}'` });
    }
    const sim = await simulations.start({
      scenario: parsed.data.scenario as SimulationScenario,
      service: parsed.data.service,
      namespace: parsed.data.namespace
    });
    auditChain.append({
      actor: auth.actor,
      role: auth.role,
      action: `simulation.start.${sim.scenario}`,
      target: sim.service,
      namespace: sim.namespace,
      outcome: "executed",
      details: `Started controlled failure simulation ${sim.id}`
    });
    return reply.code(202).send({ simulation: sim });
  });

  app.post("/api/simulations/stop", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = simulationServiceSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid simulation stop request" });
    if (parsed.data.service) simulations.stop(parsed.data.service);
    else simulations.stopAll();
    auditChain.append({
      actor: auth.actor,
      role: auth.role,
      action: "simulation.stop",
      target: parsed.data.service ?? "all",
      outcome: "executed",
      details: "Stopped controlled failure simulation"
    });
    return { stopped: true, active: simulations.list() };
  });

  app.post("/api/simulations/reset", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = simulationServiceSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid simulation reset request" });
    if (parsed.data.service) {
      await simulations.heal(parsed.data.service);
    } else {
      for (const s of simulations.list()) {
        await simulations.heal(s.service);
      }
    }
    auditChain.append({
      actor: auth.actor,
      role: auth.role,
      action: "simulation.reset",
      target: parsed.data.service ?? "all",
      outcome: "executed",
      details: "Reset simulations and emitted healthy baseline telemetry"
    });
    return { reset: true, active: simulations.list() };
  });

  app.post("/api/simulations/heal", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = simulationServiceSchema.safeParse(request.body ?? {});
    if (!parsed.success || !parsed.data.service) return reply.code(400).send({ error: "Missing service for simulation heal" });
    const existed = await simulations.heal(parsed.data.service);
    store.appendLog({
      level: "info",
      service: parsed.data.service,
      source: "recovery-sandbox",
      message: `Executed bounded ${parsed.data.action ?? "remediation"} for ${parsed.data.service} (${parsed.data.incidentId ?? "manual"})`
    });
    return { healed: true, wasActive: existed };
  });

  app.post("/api/incidents", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = createIncidentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid incident", details: parsed.error.flatten() });
    const incident = store.create(parsed.data);
    incidentsCreated.add(1, { "sentinel.incident.severity": incident.severity, "sentinel.service": incident.service });
    auditChain.append({
      actor: auth.actor,
      role: auth.role,
      action: "incident.create",
      target: incident.service,
      namespace: incident.environment,
      outcome: "allowed",
      details: incident.title
    });
    publish(incident);
    const dispatch = await queue.dispatch(incident);
    return reply.code(202).send({ incident, dispatch });
  });

  app.post("/api/incidents/:id/investigate", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const incident = store.get((request.params as { id: string }).id);
    if (!incident) return reply.code(404).send({ error: "Incident not found" });
    void analyze(incident);
    return reply.code(202).send({ incidentId: incident.id, status: "started" });
  });

  app.post("/api/incidents/:id/approve", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const incident = store.get((request.params as { id: string }).id);
    if (!incident) return reply.code(404).send({ error: "Incident not found" });
    if (incident.status !== "awaiting_approval" || incident.approval?.status !== "pending") return reply.code(409).send({ error: "This incident has no pending remediation plan" });
    if (incident.approval.requestedAt && Date.now() - Date.parse(incident.approval.requestedAt) > approvalTtlMs) {
      const expired = store.update(incident.id, {
        status: "blocked",
        approval: { ...incident.approval, status: "rejected", decidedAt: new Date().toISOString(), decidedBy: "policy-ttl", note: "Approval window expired" },
        timeline: [...incident.timeline, makeTimelineEvent("execute", "Approval window expired; human follow-up required", "blocked")]
      })!;
      publish(expired);
      return reply.code(410).send({ error: "Approval request expired; re-investigate incident before retrying" });
    }
    const parsed = approvalSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid approval metadata" });
    const approved = store.update(incident.id, {
      status: "planned",
      recoveryProgress: 62,
      approval: { ...incident.approval, status: "approved", decidedAt: new Date().toISOString(), decidedBy: parsed.data.operator, note: parsed.data.note },
      timeline: [...incident.timeline, makeTimelineEvent("execute", `Plan approved by ${parsed.data.operator}; executing bounded remediation`, "active")]
    })!;
    auditChain.append({
      actor: parsed.data.operator,
      role: auth.role,
      action: "incident.approve",
      target: incident.service,
      namespace: incident.environment,
      outcome: "allowed",
      details: `Approved remediation for ${incident.id}`
    });
    publish(approved);
    const dispatch = await queue.dispatch(approved);
    return reply.code(202).send({ incident: approved, dispatch });
  });

  app.post("/api/incidents/:id/reject", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const incident = store.get((request.params as { id: string }).id);
    if (!incident) return reply.code(404).send({ error: "Incident not found" });
    if (incident.status !== "awaiting_approval" || incident.approval?.status !== "pending") return reply.code(409).send({ error: "This incident has no pending remediation plan" });
    const parsed = approvalSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid rejection metadata" });
    const rejected = store.update(incident.id, {
      status: "blocked",
      recoveryProgress: 55,
      summary: "Remediation plan was rejected by the operator and requires human follow-up.",
      approval: { ...incident.approval, status: "rejected", decidedAt: new Date().toISOString(), decidedBy: parsed.data.operator, note: parsed.data.note },
      timeline: [...incident.timeline, makeTimelineEvent("execute", `Plan rejected by ${parsed.data.operator}; no Kubernetes command executed`, "blocked"), makeTimelineEvent("report", "Post-incident report generated for human follow-up", "complete")]
    })!;
    store.saveReport(buildPostIncidentReport(rejected));
    auditChain.append({
      actor: parsed.data.operator,
      role: auth.role,
      action: "incident.reject",
      target: incident.service,
      namespace: incident.environment,
      outcome: "blocked",
      details: `Rejected remediation for ${incident.id}`
    });
    publish(rejected);
    return reply.code(202).send({ incident: rejected });
  });

  app.post("/api/telemetry/ingest", async (request, reply) => {
    const parsed = telemetryIngestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid telemetry sample", details: parsed.error.flatten() });
    const { health, autoIncident } = await processTelemetryAndMaybeAlert(parsed.data);
    return reply.code(202).send({ health, autoIncidentId: autoIncident?.id ?? null });
  });

  app.post("/api/alerts/signoz", async (request, reply) => {
    const alert = (request.body ?? {}) as Record<string, unknown>;
    const labels = typeof alert.labels === "object" && alert.labels ? alert.labels as Record<string, unknown> : {};
    const severity = severitySchema.catch("high").parse(String(labels.severity ?? alert.severity ?? "high")) as Severity;
    const service = String(labels.service_name ?? labels.service ?? alert.service ?? "unknown-service");
    const title = String(alert.alert ?? alert.title ?? `SigNoz alert for ${service}`);
    const incident = store.create({
      title,
      severity,
      service,
      environment: String(labels.environment ?? "demo"),
      signal: JSON.stringify(alert).slice(0, 1000),
      detectionMethod: "signoz-webhook",
      detectionLatencyMs: 15
    });
    incidentsCreated.add(1, { "sentinel.incident.severity": incident.severity, "sentinel.source": "signoz-webhook" });
    publish(incident);
    const dispatch = await queue.dispatch(incident);
    return reply.code(202).send({ incidentId: incident.id, dispatch });
  });

  app.post("/api/alerts/prometheus", async (request, reply) => {
    const payload = (request.body ?? {}) as Record<string, unknown>;
    const rawAlerts = Array.isArray(payload.alerts) ? (payload.alerts as Array<Record<string, unknown>>) : [payload];
    const createdIncidents: string[] = [];
    const correlatedIncidents: string[] = [];
    const restrictedNs = new Set(["kube-system", "kube-public", "kube-node-lease", "default"]);

    for (const rawAlert of rawAlerts) {
      const labels = typeof rawAlert.labels === "object" && rawAlert.labels ? (rawAlert.labels as Record<string, unknown>) : {};
      const annotations = typeof rawAlert.annotations === "object" && rawAlert.annotations ? (rawAlert.annotations as Record<string, unknown>) : {};
      const alertStatus = String(rawAlert.status ?? payload.status ?? "firing").toLowerCase() === "resolved" ? "resolved" : "firing";
      const alertname = String(labels.alertname ?? rawAlert.alertname ?? "PrometheusAlert");
      const severity = severitySchema.catch("high").parse(String(labels.severity ?? "high")) as Severity;
      const service = String(labels.service ?? labels.app ?? labels.deployment ?? labels.pod ?? labels.instance ?? "cluster-workload").replace(/-[a-f0-9]{8,10}-[a-z0-9]{5}$/, "");
      const namespace = String(labels.namespace ?? labels.exported_namespace ?? "demo");
      const summary = String(annotations.summary ?? annotations.message ?? `${alertname} (${alertStatus}) on ${service}`);
      const description = String(annotations.description ?? summary);
      const fingerprint = String(rawAlert.fingerprint ?? `${alertname}:${namespace}:${service}`);

      let linkedIncidentId: string | null = null;
      if (alertStatus === "firing" && !restrictedNs.has(namespace)) {
        const signal = `[Prometheus ${alertname}] ${description}`.slice(0, 1000);
        const decision = store.shouldCreatePrometheusAlertIncident(service, namespace, signal);
        if (decision.create) {
          const incident = store.create({
            title: `${service} ${alertname}`,
            severity,
            service,
            environment: namespace,
            signal,
            detectionMethod: "prometheus-alert",
            detectionLatencyMs: 20
          });
          linkedIncidentId = incident.id;
          createdIncidents.push(incident.id);
          incidentsCreated.add(1, { "sentinel.incident.severity": incident.severity, "sentinel.source": "prometheus-alert" });
          store.appendLog({ level: "error", service, source: "prometheus-alertmanager", message: signal });
          auditChain.append({
            actor: "alertmanager",
            role: "admin",
            action: "incident.prometheus_alert",
            target: service,
            namespace,
            outcome: "info",
            details: `${alertname}: ${summary}`.slice(0, 300)
          });
          publish(incident);
          void queue.dispatch(incident);
        } else if (decision.correlatedIncidentId) {
          linkedIncidentId = decision.correlatedIncidentId;
          correlatedIncidents.push(decision.correlatedIncidentId);
        }
      } else if (alertStatus === "resolved") {
        store.appendLog({ level: "info", service, source: "prometheus-alertmanager", message: `Prometheus alert ${alertname} resolved for ${service} (${namespace})` });
      }

      const record: PrometheusAlertRecord = {
        id: `ALT-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        fingerprint,
        alertname,
        status: alertStatus,
        severity,
        service,
        namespace,
        summary,
        description,
        startsAt: String(rawAlert.startsAt ?? new Date().toISOString()),
        endsAt: typeof rawAlert.endsAt === "string" ? rawAlert.endsAt : undefined,
        receivedAt: new Date().toISOString(),
        incidentId: linkedIncidentId
      };
      store.recordPrometheusAlert(record);
    }

    return reply.code(202).send({
      received: rawAlerts.length,
      createdIncidents,
      correlatedIncidents
    });
  });

  app.get("/api/observability/status", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return getObservabilityStatus(store.listPrometheusAlerts());
  });
  app.get("/api/observability/metrics", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return getObservabilityMetrics();
  });
  app.get("/api/observability/alerts", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    return { alerts: store.listPrometheusAlerts() };
  });

  app.post("/api/observability/prometheus/query", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const parsed = prometheusQuerySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid PromQL query request", details: parsed.error.flatten() });
    return queryPrometheus(parsed.data);
  });

  app.get("/api/observability/logs", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const parsed = lokiQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid Loki query parameters", details: parsed.error.flatten() });
    return queryLokiLogs(parsed.data);
  });

  app.get("/api/observability/traces", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const parsed = tempoSearchSchema.safeParse(request.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid Tempo search parameters", details: parsed.error.flatten() });
    return queryTempoTraces(parsed.data);
  });

  app.get("/api/observability/traces/:traceId", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const traceId = (request.params as { traceId: string }).traceId;
    return getTempoTraceById(traceId);
  });

  app.get("/api/telemetry", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const obs = resolveObservabilityConfig();
    return {
      observabilityStack: {
        prometheusUrl: obs.prometheusUrl || null,
        alertmanagerUrl: obs.alertmanagerUrl || null,
        lokiUrl: obs.lokiUrl || null,
        tempoUrl: obs.tempoUrl || null,
        grafanaUrl: obs.grafanaPublicUrl,
        otlpEndpoint: obs.otlpEndpoint || null
      },
      signoz: {
        otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318/v1/traces",
        mcpEndpoint: process.env.SIGNOZ_MCP_URL ?? "http://localhost:8000/mcp",
        dashboardUrl: obs.grafanaPublicUrl
      },
      signals: ["traces", "metrics", "logs", "alerts"]
    };
  });

  let cachedLatestEval: unknown = null;
  let cachedBenchmark: unknown = null;

  app.get("/api/llm/status", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    try {
      const headers: Record<string, string> = {};
      if (process.env.SENTINEL_ANALYZER_API_KEY) headers["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;
      const response = await fetch(`${analyzerUrl()}/llm/status`, { headers, signal: AbortSignal.timeout(3_000) });
      if (!response.ok) throw new Error(`Analyzer returned ${response.status}`);
      return await response.json();
    } catch {
      return { enabled: false, primary: { provider: "disabled", model: "", baseUrl: "", configured: false }, fallback: null, circuitBreaker: { state: "unknown", failures: 0 }, analyzerReachable: false };
    }
  });

  app.get("/api/evals", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const fetchJson = async (path: string) => {
      try {
        const headers: Record<string, string> = {};
        if (process.env.SENTINEL_ANALYZER_API_KEY) headers["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;
        const res = await fetch(`${analyzerUrl()}${path}`, { headers, signal: AbortSignal.timeout(3_000) });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };
    const [llm, casesPayload, latestPayload] = await Promise.all([
      fetchJson("/llm/status"),
      fetchJson("/eval/cases"),
      fetchJson("/eval/latest")
    ]);
    return {
      analyzerReachable: Boolean(llm || casesPayload),
      llm: llm ?? { enabled: false, primary: { provider: "disabled", model: "", baseUrl: "", configured: false }, fallback: null, circuitBreaker: { state: "unknown", failures: 0 } },
      cases: (casesPayload as { cases?: unknown[] } | null)?.cases ?? [],
      latest: (latestPayload as { latest?: unknown } | null)?.latest ?? cachedLatestEval,
      benchmark: (latestPayload as { benchmark?: unknown } | null)?.benchmark ?? cachedBenchmark
    };
  });

  app.post("/api/evals/run", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = evalRunSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid eval run parameters", details: parsed.error.flatten() });
    try {
      const headers: Record<string, string> = { "content-type": "application/json", "x-sentinel-role": auth.role };
      if (process.env.SENTINEL_ANALYZER_API_KEY) headers["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;
      const response = await fetch(`${analyzerUrl()}/eval/run`, {
        method: "POST",
        headers,
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(Number(process.env.EVAL_TIMEOUT_MS ?? 120_000))
      });
      if (!response.ok) return reply.code(502).send({ error: `Analyzer eval returned ${response.status}` });
      const payload = await response.json();
      cachedLatestEval = payload;
      return payload;
    } catch (error) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : "Analyzer evaluation service unavailable" });
    }
  });

  app.post("/api/evals/benchmark", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "operator");
    if (!auth) return;
    const parsed = benchmarkSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid benchmark parameters" });
    try {
      const headers: Record<string, string> = { "content-type": "application/json", "x-sentinel-role": auth.role };
      if (process.env.SENTINEL_ANALYZER_API_KEY) headers["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;
      const response = await fetch(`${analyzerUrl()}/eval/benchmark`, {
        method: "POST",
        headers,
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(60_000)
      });
      if (!response.ok) return reply.code(502).send({ error: `Analyzer benchmark returned ${response.status}` });
      const payload = await response.json();
      cachedBenchmark = payload;
      return payload;
    } catch (error) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : "Analyzer benchmark unavailable" });
    }
  });

  app.get("/api/evals/report/download", async (request, reply) => {
    const auth = authorizeRequest(request, reply, "viewer");
    if (!auth) return;
    const format = (request.query as { format?: string }).format === "json" ? "json" : "markdown";
    try {
      const headers: Record<string, string> = {};
      if (process.env.SENTINEL_ANALYZER_API_KEY) headers["x-api-key"] = process.env.SENTINEL_ANALYZER_API_KEY;
      const response = await fetch(`${analyzerUrl()}/eval/report/download?format=${format}`, { headers, signal: AbortSignal.timeout(30_000) });
      if (!response.ok) return reply.code(502).send({ error: "Report download failed" });
      const content = await response.text();
      return reply
        .header("content-type", format === "json" ? "application/json" : "text/markdown")
        .header("content-disposition", `attachment; filename=sentinel-evaluation-report.${format === "json" ? "json" : "md"}`)
        .send(content);
    } catch (error) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : "Analyzer report unavailable" });
    }
  });

  return app;
}
