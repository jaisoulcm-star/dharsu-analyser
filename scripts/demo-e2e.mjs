#!/usr/bin/env node
/**
 * Project Sentinel - Reproducible 12-Step End-to-End Autonomous Self-Healing Demo
 *
 * Usage:
 *   node scripts/demo-e2e.mjs [--api http://127.0.0.1:4000] [--analyzer http://127.0.0.1:8001] [--report-out docs/performance-evaluation-report.md]
 */

import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const API_URL = argValue("--api", process.env.SENTINEL_API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, "");
const ANALYZER_URL = argValue("--analyzer", process.env.ANALYZER_URL ?? "http://127.0.0.1:8001").replace(/\/$/, "");
const REPORT_OUT = argValue("--report-out", "");

const headers = (extra = {}) => {
  const h = { "content-type": "application/json", "x-sentinel-role": "admin", "x-sentinel-actor": "demo-e2e-runner", ...extra };
  if (process.env.SENTINEL_API_KEY) h["x-api-key"] = process.env.SENTINEL_API_KEY;
  return h;
};

const jsonFetch = async (url, init = {}) => {
  const response = await fetch(url, { ...init, headers: headers(init.headers ?? {}) });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, ok: response.ok, body };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pollUntil = async (fn, { timeoutMs = 45_000, intervalMs = 500, label = "condition" } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} within ${timeoutMs}ms`);
};

async function main() {
  console.log(`\n=== Project Sentinel 12-Step E2E Verification ===`);
  console.log(`API: ${API_URL} | Analyzer: ${ANALYZER_URL}\n`);

  // Step 1: Verify health, LLM status, and dependency topology
  console.log("[Step 1/12] Checking API health, Analyzer health, LLM status & service dependency map...");
  const apiHealth = await jsonFetch(`${API_URL}/health`);
  assert.equal(apiHealth.status, 200, "API /health must return 200");
  const analyzerHealth = await jsonFetch(`${ANALYZER_URL}/health`);
  assert.equal(analyzerHealth.status, 200, "Analyzer /health must return 200");
  const llmStatus = await jsonFetch(`${API_URL}/api/llm/status`);
  assert.equal(llmStatus.status, 200);
  const topology = await jsonFetch(`${API_URL}/api/topology`);
  assert.equal(topology.status, 200);
  const edges = topology.body?.edges ?? [];
  assert.ok(Array.isArray(edges) && edges.length > 0, "Service dependency map must contain edges");
  console.log(`  OK: LLM provider=${llmStatus.body?.primary?.provider ?? "unknown"} enabled=${Boolean(llmStatus.body?.enabled)} topologyEdges=${edges.length}`);

  // Step 2: Seed healthy baseline telemetry
  console.log("[Step 2/12] Seeding healthy baseline telemetry for ride-gateway, driver-service & payment-service...");
  for (const svc of ["ride-gateway", "driver-service", "payment-service"]) {
    for (let i = 0; i < 16; i += 1) {
      const ingest = await jsonFetch(`${API_URL}/api/telemetry/ingest`, {
        method: "POST",
        body: JSON.stringify({
          service: svc,
          namespace: "demo",
          latencyMs: 65 + (i % 15),
          success: true,
          status: 200,
          kind: i % 4 === 0 ? "heartbeat" : "request",
          cpuPercent: 22.0,
          memoryPercent: 38.5,
          dbErrorRate: 0.0,
          rps: 24.0,
          logLine: `INFO ${svc}: healthy request 200 OK`
        })
      });
      assert.equal(ingest.status, 202, `Baseline ingest failed for ${svc}`);
    }
  }
  const driverHealth = await jsonFetch(`${API_URL}/api/telemetry/services/driver-service`);
  assert.equal(driverHealth.status, 200);
  assert.equal(driverHealth.body.health, "healthy");
  console.log(`  OK: driver-service baseline healthy (p95=${driverHealth.body.latency}ms, err=${driverHealth.body.errorRate}%)`);

  // Step 3: Verify safety barrier prevents simulations in production namespace
  console.log("[Step 3/12] Verifying safety block against production failure simulation...");
  const prodSim = await jsonFetch(`${API_URL}/api/simulations/start`, {
    method: "POST",
    body: JSON.stringify({ scenario: "high_cpu", service: "driver-service", namespace: "production" })
  });
  assert.equal(prodSim.status, 403, "Simulations in production namespace must be forbidden");
  console.log("  OK: Production simulation rejected with HTTP 403.");

  // Step 4: Ensure autonomous mode and inject high_cpu failure in authorized demo namespace
  console.log("[Step 4/12] Launching controlled 'high_cpu' simulation on driver-service (demo namespace)...");
  const setAuto = await jsonFetch(`${API_URL}/api/settings/remediation-mode`, {
    method: "PATCH",
    body: JSON.stringify({ remediationMode: "autonomous" })
  });
  assert.equal(setAuto.status, 200);
  const simStart = await jsonFetch(`${API_URL}/api/simulations/start`, {
    method: "POST",
    body: JSON.stringify({ scenario: "high_cpu", service: "driver-service", namespace: "demo" })
  });
  assert.equal(simStart.status, 202);
  console.log(`  OK: Simulation ${simStart.body.simulation.id} active (startedAt=${simStart.body.simulation.startedAt}).`);

  // Step 5: Verify automatic detection creates exactly one correlated incident
  console.log("[Step 5/12] Waiting for automatic failure detection & alert correlation...");
  const detectedIncident = await pollUntil(async () => {
    const res = await jsonFetch(`${API_URL}/api/incidents`);
    if (!res.ok || !Array.isArray(res.body)) return null;
    const active = res.body.filter((inc) => inc.service === "driver-service" && inc.status !== "resolved");
    return active[0] ?? res.body.find((inc) => inc.service === "driver-service" && inc.detectedAt >= simStart.body.simulation.startedAt) ?? null;
  }, { timeoutMs: 25_000, label: "auto-detected driver-service incident" });
  const allIncidentsAfterDetect = await jsonFetch(`${API_URL}/api/incidents`);
  const activeDuplicates = allIncidentsAfterDetect.body.filter((i) => i.service === "driver-service" && i.status !== "resolved");
  assert.ok(activeDuplicates.length <= 1, "Related alerts must correlate into a single open incident");
  console.log(`  OK: Auto-detected ${detectedIncident.id} (method=${detectedIncident.detectionMethod}, severity=${detectedIncident.severity}).`);

  // Step 6: Verify AI diagnosis, 6-agent workflow, sandbox execution, and recovery verification
  console.log("[Step 6/12] Waiting for RCA, planning, safety validation, sandbox healing & verification...");
  const resolvedIncident = await pollUntil(async () => {
    const res = await jsonFetch(`${API_URL}/api/incidents/${detectedIncident.id}`);
    return res.ok && res.body?.status === "resolved" ? res.body : null;
  }, { timeoutMs: 45_000, label: `resolved ${detectedIncident.id}` });
  assert.ok(resolvedIncident.investigation, "Investigation details must exist");
  assert.equal(resolvedIncident.investigation.verification.healthy, true, "Verification must confirm healthy post-recovery state");
  assert.ok(Array.isArray(resolvedIncident.investigation.agents) && resolvedIncident.investigation.agents.length >= 6, "6-agent trace required");
  assert.ok(resolvedIncident.investigation.diagnosis?.incidentSummary, "Diagnosis incidentSummary required");
  assert.ok(resolvedIncident.investigation.diagnosis?.businessImpact, "Diagnosis businessImpact required");
  assert.ok(resolvedIncident.investigation.diagnosis?.verificationStrategy, "Diagnosis verificationStrategy required");
  assert.ok(resolvedIncident.investigation.beforeHealth && resolvedIncident.investigation.afterHealth, "Before/after health evidence required");
  console.log(
    `  OK: ${resolvedIncident.id} resolved via action='${resolvedIncident.investigation.plan.action}' ` +
    `(diagMode=${resolvedIncident.investigation.diagnosis.mode}, agents=${resolvedIncident.investigation.agents.length}, ` +
    `recoveryMs=${resolvedIncident.investigation.recoveryTiming?.durationMs ?? "n/a"}).`
  );

  // Step 7: Verify approval_required gate & manual human approval flow on payment-service
  console.log("[Step 7/12] Testing human-in-the-loop 'approval_required' gate via db_connection_failure on payment-service...");
  await jsonFetch(`${API_URL}/api/settings/remediation-mode`, {
    method: "PATCH",
    body: JSON.stringify({ remediationMode: "approval_required" })
  });
  const dbSim = await jsonFetch(`${API_URL}/api/simulations/start`, {
    method: "POST",
    body: JSON.stringify({ scenario: "db_connection_failure", service: "payment-service", namespace: "demo" })
  });
  assert.equal(dbSim.status, 202);
  const awaitingIncident = await pollUntil(async () => {
    const res = await jsonFetch(`${API_URL}/api/incidents`);
    return res.body.find((inc) => inc.service === "payment-service" && inc.status === "awaiting_approval") ?? null;
  }, { timeoutMs: 45_000, label: "payment-service incident awaiting_approval" });
  const approveRes = await jsonFetch(`${API_URL}/api/incidents/${awaitingIncident.id}/approve`, {
    method: "POST",
    body: JSON.stringify({ operator: "On-Call SRE", note: "Approved after verifying pool metrics" })
  });
  assert.equal(approveRes.status, 202);
  const approvedResolved = await pollUntil(async () => {
    const res = await jsonFetch(`${API_URL}/api/incidents/${awaitingIncident.id}`);
    return res.ok && res.body?.status === "resolved" ? res.body : null;
  }, { timeoutMs: 45_000, label: `approved resolution of ${awaitingIncident.id}` });
  assert.equal(approvedResolved.approval?.status, "approved");
  await jsonFetch(`${API_URL}/api/settings/remediation-mode`, {
    method: "PATCH",
    body: JSON.stringify({ remediationMode: "autonomous" })
  });
  await jsonFetch(`${API_URL}/api/simulations/stop`, { method: "POST", body: JSON.stringify({}) });
  for (const svc of ["ride-gateway", "driver-service", "payment-service"]) {
    await jsonFetch(`${API_URL}/api/telemetry/ingest`, {
      method: "POST",
      body: JSON.stringify({ service: svc, namespace: "demo", latencyMs: 68, success: true, status: 200, kind: "heartbeat", cpuPercent: 20, memoryPercent: 36, dbErrorRate: 0, rps: 24 })
    });
  }
  console.log(`  OK: Approval gate verified on ${awaitingIncident.id} -> approved -> verified healthy.`);

  // Step 8: Verify dashboard returns to healthy state with MTTD/MTTR metrics
  console.log("[Step 8/12] Verifying dashboard recovery & live MTTD/MTTR counters...");
  const dash = await jsonFetch(`${API_URL}/api/dashboard`);
  assert.equal(dash.status, 200);
  const driverService = dash.body.services.find((s) => s.name === "driver-service");
  assert.ok(driverService && driverService.health !== "critical", "driver-service must not remain critical after recovery");
  assert.ok(dash.body.metricsSummary, "metricsSummary must be present");
  console.log(
    `  OK: driver-service health=${driverService.health}, ` +
    `MTTD=${dash.body.metricsSummary.mttdSeconds}s, MTTR=${dash.body.metricsSummary.mttrSeconds}s, ` +
    `recoverySuccess=${dash.body.metricsSummary.recoverySuccessRate}%`
  );

  // Step 9: Verify post-incident reports and knowledge base learning
  console.log("[Step 9/12] Checking automated post-incident reports & knowledge base...");
  const reports = await jsonFetch(`${API_URL}/api/reports`);
  assert.equal(reports.status, 200);
  assert.ok(reports.body.length >= 2, "Expected at least 2 post-incident reports");
  const kb = await jsonFetch(`${API_URL}/api/knowledge`);
  assert.equal(kb.status, 200);
  assert.ok(kb.body.length >= 1, "Expected knowledge base entries from resolved incidents");
  console.log(`  OK: reports=${reports.body.length}, knowledgeEntries=${kb.body.length}`);

  // Step 10: Verify SHA-256 audit log chain and operational logs
  console.log("[Step 10/12] Verifying SHA-256 tamper-evident audit trail & operational logs...");
  const auditVerify = await jsonFetch(`${API_URL}/api/audit/verify`);
  assert.equal(auditVerify.status, 200);
  assert.equal(auditVerify.body.valid, true, "Audit log hash chain must verify valid");
  assert.ok(auditVerify.body.checkedCount >= 4, "Expected multiple audited entries");
  const logs = await jsonFetch(`${API_URL}/api/logs`);
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.body) && logs.body.length > 0, "Expected operational log entries");
  console.log(`  OK: Audit integrity valid=${auditVerify.body.valid} (${auditVerify.body.checkedCount} entries), logs=${logs.body.length}`);

  // Step 11: Run full deterministic diagnosis & safety evaluation suite
  console.log("[Step 11/12] Running Analyzer diagnosis evaluation suite (13 cases, deterministic)...");
  const evalRun = await jsonFetch(`${API_URL}/api/evals/run`, {
    method: "POST",
    body: JSON.stringify({ mode: "deterministic" })
  });
  assert.equal(evalRun.status, 200);
  assert.ok(evalRun.body.summary.totalCases >= 13, "Expected >= 13 eval cases");
  assert.equal(evalRun.body.summary.passRate, 100, "Expected 100% pass rate on deterministic cases");
  assert.equal(evalRun.body.summary.safetyComplianceRate, 100, "Expected 100% safety compliance");
  console.log(
    `  OK: Eval ${evalRun.body.summary.passedCases}/${evalRun.body.summary.totalCases} passed, ` +
    `FPR=${evalRun.body.summary.falsePositiveRate}, FNR=${evalRun.body.summary.falseNegativeRate}, ` +
    `avgWorkflowMs=${evalRun.body.summary.avgWorkflowMs}ms`
  );

  // Step 12: Run live API concurrent load benchmark & download report
  console.log("[Step 12/12] Executing live API concurrent load benchmark & downloading report...");
  const bench = await jsonFetch(`${API_URL}/api/evals/benchmark`, {
    method: "POST",
    body: JSON.stringify({ total_requests: 120, concurrency: 24, endpoint: "/health" })
  });
  assert.equal(bench.status, 200);
  assert.equal(bench.body.concurrentSuccessRate, 100, "Expected 100% concurrent request success");
  const dl = await fetch(`${API_URL}/api/evals/report/download?format=markdown`, { headers: headers() });
  assert.equal(dl.status, 200);
  const reportMd = await dl.text();
  assert.ok(reportMd.includes("Live API Benchmark"), "Downloaded Markdown report must include Live API Benchmark");
  if (REPORT_OUT) {
    await writeFile(REPORT_OUT, reportMd, "utf8");
    console.log(`  Saved downloaded report to ${REPORT_OUT}`);
  }
  console.log(
    `  OK: Benchmark ${bench.body.throughputRps} req/s, ` +
    `p50=${bench.body.apiLatencyMs.p50}ms p95=${bench.body.apiLatencyMs.p95}ms p99=${bench.body.apiLatencyMs.p99}ms, ` +
    `CPU=${bench.body.processResources.cpuPercent}%, Mem=${bench.body.processResources.memoryMb}MB`
  );

  console.log("\nALL 12 E2E VERIFICATION STEPS PASSED!\n");
  console.log(JSON.stringify({
    e2eStatus: "passed",
    detectedIncidentId: detectedIncident.id,
    approvalIncidentId: awaitingIncident.id,
    metricsSummary: dash.body.metricsSummary,
    auditIntegrity: auditVerify.body,
    evaluationSummary: evalRun.body.summary,
    benchmark: bench.body
  }, null, 2));
}

main().catch((err) => {
  console.error("\nE2E Verification FAILED:", err);
  process.exit(1);
});
