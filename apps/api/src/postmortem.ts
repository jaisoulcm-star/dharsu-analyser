import type { Incident, PostIncidentReport } from "./types.js";

const beforeSummary = (incident: Incident): string => {
  const before = incident.investigation?.beforeHealth as Record<string, unknown> | undefined;
  if (before) {
    const p95 = Number(before.p95LatencyMs ?? 0);
    const err = Number(before.errorRate ?? 0);
    const cpu = Number(before.cpuPercent ?? 0);
    const mem = Number(before.memoryPercent ?? 0);
    return `Before: p95=${p95}ms, errorRate=${err}%, CPU=${cpu}%, Mem=${mem}%.`;
  }
  const kubernetes = incident.investigation?.telemetry.kubernetes ?? {};
  const desired = Number(kubernetes.desiredReplicas);
  const available = Number(kubernetes.availableReplicas);
  if (Number.isFinite(desired) && Number.isFinite(available)) return `${available}/${desired} replicas ready when Sentinel investigated.`;
  return "Kubernetes replica state was unavailable when the investigation began.";
};

const prevention = (incident: Incident): string => {
  const aiAdvice = incident.investigation?.diagnosis?.preventionRecommendation?.trim();
  if (aiAdvice) return aiAdvice;
  const action = incident.investigation?.plan.action;
  if (action === "scale") return "Review autoscaling thresholds and dependency connection-pool capacity so demand can be absorbed before the SLO is breached.";
  if (action === "rollback") return "Add a canary rollout and release health gate so a crash-looping revision is stopped before it reaches all replicas.";
  if (action === "restart") return "Review startup probes, resource limits, and the service dependency retry policy to reduce repeat restarts.";
  return "Keep the alert routed to the owning team and investigate the correlated trace, log, and Kubernetes evidence.";
};

export const buildPostIncidentReport = (incident: Incident): PostIncidentReport => {
  const investigation = incident.investigation;
  const recovered = incident.status === "resolved";
  const blocked = incident.status === "blocked";
  const createdAt = new Date(incident.createdAt).getTime();
  const resolvedAt = recovered ? new Date(incident.updatedAt).getTime() : undefined;
  const verification = investigation?.verification.details ?? [];
  const afterHealth = investigation?.afterHealth as Record<string, unknown> | undefined;
  const afterState = afterHealth
    ? `After: p95=${Number(afterHealth.p95LatencyMs ?? 0)}ms, errorRate=${Number(afterHealth.errorRate ?? 0)}%, CPU=${Number(afterHealth.cpuPercent ?? 0)}%. ${verification.join(" ")}`
    : verification.join(" ") || "Verification has not completed yet.";

  return {
    id: `RPT-${incident.id.replace(/^INC-/, "")}`,
    incidentId: incident.id,
    createdAt: incident.updatedAt,
    outcome: recovered ? "recovered" : blocked ? "blocked" : "awaiting_review",
    title: `${incident.service} post-incident report`,
    service: incident.service,
    severity: incident.severity,
    whatFailed: investigation?.rootCause ?? incident.summary ?? incident.signal,
    evidence: investigation?.evidence ?? [incident.signal],
    actionTaken: investigation
      ? `${investigation.plan.action}: ${investigation.execution.outcome}`
      : "No remediation was executed.",
    beforeState: beforeSummary(incident),
    afterState,
    detectedAt: incident.detectedAt ?? incident.createdAt,
    recoveredAt: recovered ? incident.updatedAt : undefined,
    recoveryDurationSeconds: recovered && resolvedAt ? Math.max(0, Math.round((resolvedAt - createdAt) / 1000)) : undefined,
    preventionRecommendation: prevention(incident),
    safetySummary: investigation
      ? `${investigation.safety.allowed ? "Passed" : "Did not pass"} the scoped safety policy. Allowed actions are scale, restart, and rollback in approved namespaces; rollout verification is required before closure.`
      : "No remediation was permitted until the safety policy has evidence to evaluate."
  };
};
