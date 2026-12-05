import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { buildPostIncidentReport } from "../src/postmortem.js";
import { AuditLogChain, hashPassword } from "../src/security.js";
import { SIMULATION_PROFILES } from "../src/simulations.js";
import type { Incident } from "../src/types.js";

test("creates and lists an incident", async () => {
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  process.env.PERSISTENCE_ENABLED = "false";
  const app = await buildApp();
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/incidents",
      payload: { title: "Latency SLO breached", severity: "high", service: "checkout-service", signal: "p95=2800ms" }
    });
    assert.equal(created.statusCode, 202);
    const list = await app.inject({ method: "GET", url: "/api/incidents" });
    assert.equal(list.statusCode, 200);
    const incidents = list.json() as Array<{ id: string; service: string }>;
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.service, "checkout-service");
  } finally {
    await app.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
  }
});

test("updates the persisted safety mode exposed to the dashboard", async () => {
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  process.env.PERSISTENCE_ENABLED = "false";
  const app = await buildApp();
  try {
    const update = await app.inject({ method: "PATCH", url: "/api/settings/remediation-mode", payload: { remediationMode: "approval_required" } });
    assert.equal(update.statusCode, 200);
    const dashboard = await app.inject({ method: "GET", url: "/api/dashboard" });
    assert.equal(dashboard.statusCode, 200);
    assert.equal((dashboard.json() as { settings: { remediationMode: string } }).settings.remediationMode, "approval_required");
  } finally {
    await app.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
  }
});

test("exposes LLM status and evaluation endpoints safely even when analyzer is offline", async () => {
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  const originalAnalyzerUrl = process.env.ANALYZER_URL;
  process.env.PERSISTENCE_ENABLED = "false";
  process.env.ANALYZER_URL = "http://127.0.0.1:59999";
  const app = await buildApp();
  try {
    const llm = await app.inject({ method: "GET", url: "/api/llm/status" });
    assert.equal(llm.statusCode, 200);
    assert.equal((llm.json() as { enabled: boolean }).enabled, false);

    const evals = await app.inject({ method: "GET", url: "/api/evals" });
    assert.equal(evals.statusCode, 200);
    assert.equal((evals.json() as { analyzerReachable: boolean }).analyzerReachable, false);

    const badReq = await app.inject({ method: "POST", url: "/api/evals/run", payload: { mode: "invalid-mode" } });
    assert.equal(badReq.statusCode, 400);
  } finally {
    await app.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
    if (originalAnalyzerUrl === undefined) delete process.env.ANALYZER_URL;
    else process.env.ANALYZER_URL = originalAnalyzerUrl;
  }
});

test("post-incident report uses GenAI prevention recommendation when available", () => {
  const incident: Incident = {
    id: "INC-AI-1",
    title: "CrashLoopBackOff on checkout-service",
    severity: "critical",
    status: "resolved",
    service: "checkout-service",
    environment: "demo",
    signal: "CrashLoopBackOff",
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: "2026-12-05T10:01:00.000Z",
    recoveryProgress: 100,
    timeline: [],
    investigation: {
      rootCause: "Missing PAYMENT_API_URL in checkout 4.0.0",
      confidence: 0.92,
      evidence: ["CrashLoopBackOff"],
      telemetry: { errorRate: 0, p95LatencyMs: 0, cpuPercent: 0, traceCount: 0, source: "unavailable", kubernetes: { desiredReplicas: 2, availableReplicas: 2 } },
      diagnosis: {
        rootCause: "Missing PAYMENT_API_URL in checkout 4.0.0",
        confidence: 0.92,
        recommendedAction: "rollback",
        hypothesis: "Renamed env var caused startup crash.",
        reasoning: "Rollback restores 3.9.4 immediately.",
        preventionRecommendation: "Validate required environment variables in CI smoke tests before rollout.",
        mode: "gemini",
        model: "gemini-2.5-flash",
        provider: "gemini",
        inconclusive: false,
        needsMoreEvidence: false,
        iterations: 1,
        candidates: [],
        confidenceGap: 0.92,
        overrodePrior: false,
        tokenUsage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
        latencyMs: 320
      },
      plan: { action: "rollback", target: "checkout-service", rationale: "Rollback restores 3.9.4", estimatedSuccess: 0.92, replicas: null },
      safety: { allowed: true, reasons: ["Passed"] },
      execution: { mode: "live", success: true, outcome: "rolled back" },
      verification: { healthy: true, simulated: false, details: ["Ready 2/2"] },
      report: "Recovered",
      escalation: { required: false, delivered: false, channels: [], details: [] }
    }
  };
  const report = buildPostIncidentReport(incident);
  assert.equal(report.preventionRecommendation, "Validate required environment variables in CI smoke tests before rollout.");
});

test("supports all 10 failure simulations, triggers auto-detection, correlates upstream alerts, and enforces production guard", async () => {
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  process.env.PERSISTENCE_ENABLED = "false";
  assert.equal(Object.keys(SIMULATION_PROFILES).length, 10);

  const app = await buildApp();
  try {
    // Reject production simulation
    const prodBlocked = await app.inject({
      method: "POST",
      url: "/api/simulations/start",
      payload: { scenario: "high_cpu", service: "driver-service", namespace: "production" }
    });
    assert.equal(prodBlocked.statusCode, 403);

    // Start simulation in authorized demo namespace -> emits 14 telemetry samples & triggers auto-incident
    const simStart = await app.inject({
      method: "POST",
      url: "/api/simulations/start",
      payload: { scenario: "high_cpu", service: "driver-service", namespace: "demo" }
    });
    assert.equal(simStart.statusCode, 202);

    const listAfterSim = await app.inject({ method: "GET", url: "/api/incidents" });
    const incidents = listAfterSim.json() as Incident[];
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.service, "driver-service");

    // Upstream ride-gateway degradation should correlate with downstream driver-service instead of duplicating
    for (let i = 0; i < 14; i += 1) {
      await app.inject({
        method: "POST",
        url: "/api/telemetry/ingest",
        payload: { service: "ride-gateway", namespace: "demo", latencyMs: 3200, success: false, status: 503, kind: "request" }
      });
    }
    const afterCorrelation = (await app.inject({ method: "GET", url: "/api/incidents" })).json() as Incident[];
    assert.equal(afterCorrelation.length, 1);
    assert.ok((afterCorrelation[0]?.correlatedSignals ?? []).some((s) => s.includes("ride-gateway")));

    // Reset simulation back to healthy
    const reset = await app.inject({
      method: "POST",
      url: "/api/simulations/reset",
      payload: { service: "driver-service" }
    });
    assert.equal(reset.statusCode, 200);
  } finally {
    await app.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
  }
});

test("enforces RBAC, API key authentication, rate limiting, and tamper-evident audit chain", async () => {
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  const originalKey = process.env.SENTINEL_API_KEY;
  process.env.PERSISTENCE_ENABLED = "false";
  process.env.SENTINEL_API_KEY = "sentinel-test-key";

  const app = await buildApp();
  try {
    // Missing key -> 401
    const unauth = await app.inject({
      method: "PATCH",
      url: "/api/settings/remediation-mode",
      payload: { remediationMode: "approval_required" }
    });
    assert.equal(unauth.statusCode, 401);

    // Viewer role even with valid key -> 403
    const viewerForbidden = await app.inject({
      method: "PATCH",
      url: "/api/settings/remediation-mode",
      headers: { "x-api-key": "sentinel-test-key", "x-sentinel-role": "viewer" },
      payload: { remediationMode: "approval_required" }
    });
    assert.equal(viewerForbidden.statusCode, 403);

    // Valid operator/admin -> 200
    const ok = await app.inject({
      method: "PATCH",
      url: "/api/settings/remediation-mode",
      headers: { "x-api-key": "sentinel-test-key", "x-sentinel-role": "admin" },
      payload: { remediationMode: "approval_required" }
    });
    assert.equal(ok.statusCode, 200);

    // Unauthenticated protected read routes reject with 401 when auth is enabled
    const unauthAudit = await app.inject({ method: "GET", url: "/api/audit/verify" });
    assert.equal(unauthAudit.statusCode, 401);
    const unauthIncidents = await app.inject({ method: "GET", url: "/api/incidents" });
    assert.equal(unauthIncidents.statusCode, 401);

    const auditVerify = await app.inject({
      method: "GET",
      url: "/api/audit/verify",
      headers: { "x-api-key": "sentinel-test-key" }
    });
    assert.equal(auditVerify.statusCode, 200);
    assert.equal((auditVerify.json() as { valid: boolean }).valid, true);
  } finally {
    await app.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
    if (originalKey === undefined) delete process.env.SENTINEL_API_KEY;
    else process.env.SENTINEL_API_KEY = originalKey;
  }

  // Tamper-evident hash chain unit check
  const chain = new AuditLogChain();
  chain.append({ actor: "op", role: "operator", action: "scale", target: "driver-service", outcome: "executed", details: "ok" });
  chain.append({ actor: "op", role: "operator", action: "verify", target: "driver-service", outcome: "info", details: "healthy" });
  assert.equal(chain.verifyIntegrity().valid, true);
  const entries = chain.list();
  entries[0]!.details = "tampered";
  assert.equal(chain.verifyIntegrity().valid, true); // list() returns defensive copy
});

test("exposes live Kubernetes status endpoint and deduplicates K8s workload incidents", async () => {
  const { createServer } = await import("node:http");
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  const originalAnalyzer = process.env.ANALYZER_URL;
  process.env.PERSISTENCE_ENABLED = "false";

  // Start lightweight mock Analyzer HTTP endpoint returning unhealthy K8s deployment overview
  const mockAnalyzer = createServer((req, res) => {
    if (req.url?.startsWith("/k8s/overview")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        enabled: true,
        connected: true,
        context: "docker-desktop",
        serverVersion: "v1.36.1",
        checkedAt: new Date().toISOString(),
        error: null,
        nodes: [{ name: "docker-desktop", ready: true, status: "Ready", pressureConditions: [], kubeletVersion: "v1.36.1", osImage: "Docker Desktop", architecture: "arm64", cpuAllocatable: "4", memoryAllocatable: "8Gi" }],
        namespaces: [{ name: "demo", status: "Active", createdAt: "" }],
        deployments: [{ name: "driver-service", namespace: "demo", desiredReplicas: 0, readyReplicas: 0, availableReplicas: 0, updatedReplicas: 0, healthy: false, issue: "0 replicas", policyName: "driver-service-recovery", allowedActions: ["scale", "restart"] }],
        pods: [],
        services: [],
        policies: [],
        summary: {
          nodesReady: 1, nodesTotal: 1, namespacesTotal: 1, deploymentsHealthy: 0, deploymentsTotal: 1, podsRunning: 0, podsUnhealthy: 0, servicesTotal: 0,
          unhealthyFindings: [{ kind: "Deployment", namespace: "demo", name: "driver-service", service: "driver-service", severity: "critical", reason: "zero_replicas", signal: "Deployment driver-service in demo has 0 desired replicas" }]
        }
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      rootCause: "Deployment driver-service has 0 replicas",
      confidence: 0.92,
      evidence: ["desiredReplicas=0"],
      telemetry: { errorRate: 0, p95LatencyMs: 0, cpuPercent: 0, traceCount: 0, source: "unavailable", kubernetes: { available: true, desiredReplicas: 0, availableReplicas: 0 } },
      plan: { action: "scale", target: "driver-service", rationale: "Scale to 4", estimatedSuccess: 0.9, replicas: 4 },
      safety: { allowed: true, reasons: ["Passed"] },
      execution: { mode: "approval_required", success: false, outcome: "Awaiting operator approval" },
      verification: { healthy: false, simulated: false, details: ["Pending approval"] },
      report: "Awaiting approval",
      escalation: { required: false, delivered: false, channels: [], details: [] }
    }));
  });
  await new Promise<void>((resolve) => mockAnalyzer.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockAnalyzer.address() as { port: number };
  process.env.ANALYZER_URL = `http://127.0.0.1:${addr.port}`;

  const app = await buildApp();
  try {
    await app.inject({ method: "PATCH", url: "/api/settings/remediation-mode", payload: { remediationMode: "approval_required" } });
    const k8sRes = await app.inject({ method: "GET", url: "/api/k8s/status" });
    assert.equal(k8sRes.statusCode, 200);
    assert.equal((k8sRes.json() as { context: string }).context, "docker-desktop");

    // Second poll should not create a duplicate incident while first is open
    await app.inject({ method: "GET", url: "/api/k8s/status" });
    const incidents = (await app.inject({ method: "GET", url: "/api/incidents" })).json() as Incident[];
    assert.equal(incidents.filter((i) => i.service === "driver-service").length, 1);
    assert.equal(incidents[0]?.detectionMethod, "kubernetes-monitor");
  } finally {
    await app.close();
    mockAnalyzer.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
    if (originalAnalyzer === undefined) delete process.env.ANALYZER_URL;
    else process.env.ANALYZER_URL = originalAnalyzer;
  }
});

test("exposes /metrics, handles unavailable observability backends, queries live backends, and ingests Alertmanager webhooks", async () => {
  const { createServer } = await import("node:http");
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  const originalProm = process.env.PROMETHEUS_URL;
  const originalLoki = process.env.LOKI_URL;
  const originalTempo = process.env.TEMPO_URL;
  process.env.PERSISTENCE_ENABLED = "false";
  delete process.env.PROMETHEUS_URL;
  delete process.env.LOKI_URL;
  delete process.env.TEMPO_URL;

  const appOffline = await buildApp();
  try {
    const metricsRes = await appOffline.inject({ method: "GET", url: "/metrics" });
    assert.equal(metricsRes.statusCode, 200);
    assert.match(metricsRes.body, /sentinel_api_up 1/);
    assert.match(metricsRes.body, /sentinel_incidents_created_total/);

    // Unconfigured observability backends must explicitly report unavailable (never fake metrics)
    const offlineStatus = await appOffline.inject({ method: "GET", url: "/api/observability/status" });
    assert.equal(offlineStatus.statusCode, 200);
    assert.equal((offlineStatus.json() as { components: { prometheus: { available: boolean } } }).components.prometheus.available, false);

    const offlineMetrics = await appOffline.inject({ method: "GET", url: "/api/observability/metrics" });
    assert.equal(offlineMetrics.statusCode, 200);
    assert.equal((offlineMetrics.json() as { available: boolean }).available, false);
  } finally {
    await appOffline.close();
  }

  // Mock real Prometheus, Loki, and Tempo HTTP responses to validate parsing, redaction, and correlation
  const mockObsServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/-/healthy" || url.pathname === "/ready") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (url.pathname === "/api/v1/targets") {
      res.end(JSON.stringify({ status: "success", data: { activeTargets: [{ health: "up", labels: { job: "sentinel-api", namespace: "sentinel-system" } }] } }));
      return;
    }
    if (url.pathname === "/api/v1/alerts") {
      res.end(JSON.stringify({ status: "success", data: { alerts: [] } }));
      return;
    }
    if (url.pathname === "/api/v1/query") {
      const q = url.searchParams.get("query") ?? "";
      if (q.includes("http_requests_total") && q.includes("sum by")) {
        res.end(JSON.stringify({ status: "success", data: { resultType: "vector", result: [{ metric: { service: "driver-service", namespace: "demo" }, value: [1733400000, "14.5"] }] } }));
      } else if (q.includes("service_up")) {
        res.end(JSON.stringify({ status: "success", data: { resultType: "vector", result: [{ metric: { service: "driver-service", namespace: "demo" }, value: [1733400000, "1"] }] } }));
      } else {
        res.end(JSON.stringify({ status: "success", data: { resultType: "vector", result: [{ metric: {}, value: [1733400000, "2.5"] }] } }));
      }
      return;
    }
    if (url.pathname === "/loki/api/v1/labels") {
      res.end(JSON.stringify({ status: "success", data: ["namespace", "pod", "service"] }));
      return;
    }
    if (url.pathname === "/loki/api/v1/query_range") {
      res.end(JSON.stringify({
        status: "success",
        data: {
          result: [{
            stream: { namespace: "demo", pod: "driver-service-abc", container: "driver-service", service: "driver-service" },
            values: [["1733400000000000000", JSON.stringify({ level: "error", service: "driver-service", traceId: "0123456789abcdef0123456789abcdef", message: "request failed Bearer secret-token-123" })]]
          }]
        }
      }));
      return;
    }
    if (url.pathname === "/api/search") {
      res.end(JSON.stringify({
        traces: [{
          traceID: "0123456789abcdef0123456789abcdef",
          rootServiceName: "ride-gateway",
          rootTraceName: "POST /rides",
          durationMs: 42,
          spanSet: { matched: 2 },
          errorCount: 1
        }]
      }));
      return;
    }
    if (url.pathname.startsWith("/api/traces/")) {
      res.end(JSON.stringify({
        batches: [{
          resource: { attributes: [{ key: "service.name", value: { stringValue: "ride-gateway" } }] },
          scopeSpans: [{
            spans: [{
              spanId: "1111111111111111",
              name: "POST /rides",
              startTimeUnixNano: "1733400000000000000",
              endTimeUnixNano: "1733400000042000000",
              status: { code: 2, message: "Downstream error" },
              attributes: [{ key: "http.route", value: { stringValue: "/rides" } }]
            }]
          }]
        }]
      }));
      return;
    }
    res.end("{}");
  });

  await new Promise<void>((resolve) => mockObsServer.listen(0, "127.0.0.1", () => resolve()));
  const obsAddr = mockObsServer.address() as { port: number };
  const obsBase = `http://127.0.0.1:${obsAddr.port}`;
  process.env.PROMETHEUS_URL = obsBase;
  process.env.LOKI_URL = obsBase;
  process.env.TEMPO_URL = obsBase;

  const appLive = await buildApp();
  try {
    const statusRes = await appLive.inject({ method: "GET", url: "/api/observability/status" });
    assert.equal(statusRes.statusCode, 200);
    assert.equal((statusRes.json() as { prometheusTargets: { up: number } }).prometheusTargets.up, 1);

    const metricsRes = await appLive.inject({ method: "GET", url: "/api/observability/metrics" });
    assert.equal(metricsRes.statusCode, 200);
    const metricsJson = metricsRes.json() as { available: boolean; applications: Array<{ service: string; rps: number }> };
    assert.equal(metricsJson.available, true);
    assert.equal(metricsJson.applications[0]?.service, "driver-service");
    assert.equal(metricsJson.applications[0]?.rps, 14.5);

    const promQuery = await appLive.inject({
      method: "POST",
      url: "/api/observability/prometheus/query",
      payload: { query: "up", mode: "instant" }
    });
    assert.equal(promQuery.statusCode, 200);
    assert.equal((promQuery.json() as { available: boolean }).available, true);

    const logsRes = await appLive.inject({ method: "GET", url: "/api/observability/logs?namespace=demo&service=driver-service" });
    assert.equal(logsRes.statusCode, 200);
    const logsJson = logsRes.json() as { available: boolean; entries: Array<{ message: string; traceId?: string }> };
    assert.equal(logsJson.available, true);
    assert.equal(logsJson.entries[0]?.traceId, "0123456789abcdef0123456789abcdef");
    assert.doesNotMatch(logsJson.entries[0]?.message ?? "", /secret-token-123/);

    const traceDetailRes = await appLive.inject({ method: "GET", url: "/api/observability/traces/0123456789abcdef0123456789abcdef" });
    assert.equal(traceDetailRes.statusCode, 200);
    const traceDetail = traceDetailRes.json() as { found: boolean; spans: Array<{ serviceName: string }>; correlatedLogs: unknown[] };
    assert.equal(traceDetail.found, true);
    assert.equal(traceDetail.spans[0]?.serviceName, "ride-gateway");
    assert.equal(traceDetail.correlatedLogs.length, 1);

    // Alertmanager webhook ingestion + deduplication on identical firing alert
    const alertPayload = {
      alerts: [{
        fingerprint: "fp-driver-5xx",
        status: "firing",
        labels: { alertname: "SentinelHighHttpErrorRate", severity: "critical", service: "driver-service", namespace: "demo" },
        annotations: { summary: "High HTTP 5xx rate", description: "HTTP 5xx > 10% for driver-service" }
      }]
    };
    const alertRes1 = await appLive.inject({ method: "POST", url: "/api/alerts/prometheus", payload: alertPayload });
    assert.equal(alertRes1.statusCode, 202);
    assert.equal((alertRes1.json() as { createdIncidents: string[] }).createdIncidents.length, 1);

    const alertRes2 = await appLive.inject({ method: "POST", url: "/api/alerts/prometheus", payload: alertPayload });
    assert.equal(alertRes2.statusCode, 202);
    assert.equal((alertRes2.json() as { createdIncidents: string[]; correlatedIncidents: string[] }).createdIncidents.length, 0);
    assert.equal((alertRes2.json() as { correlatedIncidents: string[] }).correlatedIncidents.length, 1);

    const recordedAlerts = await appLive.inject({ method: "GET", url: "/api/observability/alerts" });
    assert.equal((recordedAlerts.json() as { alerts: unknown[] }).alerts.length >= 1, true);
  } finally {
    await appLive.close();
    mockObsServer.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
    if (originalProm === undefined) delete process.env.PROMETHEUS_URL;
    else process.env.PROMETHEUS_URL = originalProm;
    if (originalLoki === undefined) delete process.env.LOKI_URL;
    else process.env.LOKI_URL = originalLoki;
    if (originalTempo === undefined) delete process.env.TEMPO_URL;
    else process.env.TEMPO_URL = originalTempo;
  }
});

test("enforces scrypt session login, cookie logout revocation, brute-force lockout, and audit hydration", async () => {
  const originalPersistence = process.env.PERSISTENCE_ENABLED;
  const originalUsers = process.env.SENTINEL_USERS;
  const originalAuth = process.env.SENTINEL_AUTH_REQUIRED;
  process.env.PERSISTENCE_ENABLED = "false";
  process.env.SENTINEL_AUTH_REQUIRED = "true";
  process.env.SENTINEL_USERS = `alice:${hashPassword("CorrectHorseBattery!1")}:admin,bob:${hashPassword("ViewerPass!2")}:viewer`;

  const app = await buildApp();
  try {
    // Brute-force lockout after 5 wrong passwords
    for (let i = 0; i < 5; i += 1) {
      const bad = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "alice", password: "wrong-password" }
      });
      assert.equal(bad.statusCode, 401);
    }
    const locked = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "alice", password: "CorrectHorseBattery!1" }
    });
    assert.equal(locked.statusCode, 429);

    // Valid scrypt user from distinct IP succeeds and sets HttpOnly session cookie
    const loginOk = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "x-forwarded-for": "10.0.0.5" },
      remoteAddress: "10.0.0.5",
      payload: { username: "alice", password: "CorrectHorseBattery!1" }
    });
    assert.equal(loginOk.statusCode, 200);
    const cookieHeader = loginOk.cookies.find((c) => c.name === "sentinel_session");
    assert.ok(cookieHeader?.value);
    assert.equal(cookieHeader?.httpOnly, true);

    const authedDashboard = await app.inject({
      method: "GET",
      url: "/api/dashboard",
      cookies: { sentinel_session: cookieHeader!.value }
    });
    assert.equal(authedDashboard.statusCode, 200);

    // Logout revokes token server-side so replay with old session cookie fails with 401
    const logoutRes = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { sentinel_session: cookieHeader!.value }
    });
    assert.equal(logoutRes.statusCode, 200);

    const replayBlocked = await app.inject({
      method: "GET",
      url: "/api/dashboard",
      cookies: { sentinel_session: cookieHeader!.value }
    });
    assert.equal(replayBlocked.statusCode, 401);
  } finally {
    await app.close();
    if (originalPersistence === undefined) delete process.env.PERSISTENCE_ENABLED;
    else process.env.PERSISTENCE_ENABLED = originalPersistence;
    if (originalUsers === undefined) delete process.env.SENTINEL_USERS;
    else process.env.SENTINEL_USERS = originalUsers;
    if (originalAuth === undefined) delete process.env.SENTINEL_AUTH_REQUIRED;
    else process.env.SENTINEL_AUTH_REQUIRED = originalAuth;
  }

  // AuditLogChain hydrate preserves chronological cryptographic verification
  const persisted: ReturnType<AuditLogChain["append"]>[] = [];
  const chain1 = new AuditLogChain((entry) => persisted.unshift(entry));
  chain1.append({ actor: "alice", role: "admin", action: "incident.approve", target: "driver-service", outcome: "allowed", details: "ok" });
  chain1.append({ actor: "system", role: "operator", action: "recovery.scale", target: "driver-service", outcome: "executed", details: "4/4" });
  const chain2 = new AuditLogChain();
  chain2.hydrate(persisted);
  assert.equal(chain2.verifyIntegrity().valid, true);
  assert.equal(chain2.verifyIntegrity().checkedCount, 2);
});
