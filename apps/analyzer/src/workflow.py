"""Multi-agent Observe -> Detect -> Diagnose -> Plan -> Validate -> Heal -> Verify workflow."""

from __future__ import annotations

import asyncio
import os
import re
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Literal

from .anomaly import AnomalySignal, analyze_telemetry_anomalies, resolve_blast_radius
from .diagnosis import DiagnosisEngine, DiagnosisResult
from .kubernetes import KubernetesClient
from .live_telemetry import SentinelTelemetryClient
from .mcp_client import McpProbe, SigNozMcpClient
from .notifications import Escalation, Notifier
from .observability import ObservabilityClient, ObservabilityEvidence
from .sanitizer import clean_logs, clean_text
from .telemetry import (
    agent_stage_counter,
    record_agent_stage,
    record_safety_rejection,
    safety_rejection_counter,
    tracer,
)

Action = Literal["scale", "restart", "rollback", "none"]
SAFE_ACTIONS: set[str] = {"scale", "restart", "rollback", "none"}
FORBIDDEN_NAMESPACES: set[str] = {
    "default",
    "kube-system",
    "kube-public",
    "kube-node-lease",
    "sentinel-system",
    "production",
    "prod",
}
IDENTIFIER = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
MAX_RECOVERY_RETRIES_PER_WINDOW = 3
RECOVERY_LOOP_WINDOW_SECONDS = 300.0


@dataclass(slots=True)
class InvestigationInput:
    incident_id: str
    service: str
    namespace: str
    severity: str
    signal: str
    approval_required: bool = False
    use_llm: bool = True
    simulation_active: bool = False
    actor_role: str = "operator"
    kill_switch: bool = False


@dataclass(slots=True)
class TelemetrySnapshot:
    errorRate: float
    p95LatencyMs: int
    cpuPercent: float
    traceCount: int
    source: Literal["sentinel-live", "unavailable"]
    kubernetes: dict[str, object]
    memoryPercent: float = 0.0
    dbErrorRate: float = 0.0
    rps: float = 0.0


@dataclass(slots=True)
class ObservedContext:
    snapshot: TelemetrySnapshot
    mcp_detail: str
    mcp_probe: McpProbe
    mcp_context: list[dict[str, Any]] = field(default_factory=list)
    series: dict[str, list[float]] = field(default_factory=dict)
    logs: list[str] = field(default_factory=list)
    recent_deploys: list[dict[str, Any]] = field(default_factory=list)
    historical_incidents: list[dict[str, Any]] = field(default_factory=list)
    simulation_active: bool = False
    observability: ObservabilityEvidence | None = None
    sanitization: dict[str, Any] = field(default_factory=dict)


class RecoveryLoopGuard:
    """Prevents runaway repeated recovery attempts against the same service."""

    def __init__(self, max_attempts: int = MAX_RECOVERY_RETRIES_PER_WINDOW, window_seconds: float = RECOVERY_LOOP_WINDOW_SECONDS) -> None:
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._history: dict[str, list[float]] = {}

    def allow(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        recent = [t for t in self._history.get(key, []) if (now - t) <= self.window_seconds]
        self._history[key] = recent
        return len(recent) < self.max_attempts, len(recent)

    def record(self, key: str) -> None:
        now = time.monotonic()
        recent = [t for t in self._history.get(key, []) if (now - t) <= self.window_seconds]
        recent.append(now)
        self._history[key] = recent

    def reset(self, key: str | None = None) -> None:
        if key is None:
            self._history.clear()
        else:
            self._history.pop(key, None)


_LOOP_GUARD = RecoveryLoopGuard()


class SentinelWorkflow:
    """Specialized 6-agent pipeline with safety gates and verified recovery."""

    def __init__(
        self,
        kubernetes: KubernetesClient | None = None,
        notifier: Notifier | None = None,
        live_telemetry: SentinelTelemetryClient | None = None,
        diagnosis_engine: DiagnosisEngine | None = None,
        mcp_client: SigNozMcpClient | None = None,
        loop_guard: RecoveryLoopGuard | None = None,
        observability_client: ObservabilityClient | None = None,
    ) -> None:
        self.kubernetes = kubernetes or KubernetesClient()
        self.notifier = notifier or Notifier()
        self.live_telemetry = live_telemetry or SentinelTelemetryClient()
        self.diagnosis_engine = diagnosis_engine or DiagnosisEngine()
        self.mcp_client = mcp_client or SigNozMcpClient()
        self.loop_guard = loop_guard if loop_guard is not None else _LOOP_GUARD
        self.observability = observability_client or ObservabilityClient()

    async def run(self, request: InvestigationInput) -> dict[str, object]:
        started_perf = time.perf_counter()
        with tracer.start_as_current_span("sentinel.workflow", attributes={
            "sentinel.incident.id": request.incident_id,
            "sentinel.incident.service": request.service,
            "sentinel.incident.severity": request.severity,
        }):
            agent_trace: list[dict[str, object]] = []

            # 1. Monitoring Agent
            t0 = time.perf_counter()
            observed = await self.observe_context(request)
            telemetry = observed.snapshot
            policy = await self.load_policy(request)
            agent_trace.append({
                "agent": "MonitoringAgent",
                "status": "complete",
                "durationMs": int((time.perf_counter() - t0) * 1000),
                "summary": observed.mcp_detail,
            })

            # 2. Anomaly Detection Agent
            t1 = time.perf_counter()
            anomalies = self.detect_anomalies(observed)
            agent_trace.append({
                "agent": "AnomalyDetectionAgent",
                "status": "complete",
                "durationMs": int((time.perf_counter() - t1) * 1000),
                "summary": f"Detected {len(anomalies)} anomaly signal(s)",
            })

            # 3. Root Cause Analysis Agent (Gemini / LLM + Deterministic Ranking)
            t2 = time.perf_counter()
            diagnosis, evidence = await self.investigate_with_diagnosis(
                request, observed, policy=policy, anomalies=anomalies
            )
            root_cause = diagnosis.root_cause
            if policy:
                evidence.append(
                    f"RemediationPolicy '{policy['name']}' applies: allowed actions {', '.join(policy['allowedActions']) or 'none'}."
                )
            agent_trace.append({
                "agent": "RootCauseAnalysisAgent",
                "status": "complete",
                "durationMs": int((time.perf_counter() - t2) * 1000),
                "summary": f"{diagnosis.mode}: {root_cause[:120]}",
            })

            # 4. Recovery Planning Agent
            t3 = time.perf_counter()
            plan = self.plan(request, telemetry, root_cause, policy, diagnosis=diagnosis)
            agent_trace.append({
                "agent": "RecoveryPlanningAgent",
                "status": "complete",
                "durationMs": int((time.perf_counter() - t3) * 1000),
                "summary": f"Selected {plan['action']} for {request.service}",
            })

            # 5. Safety and Approval Agent
            t4 = time.perf_counter()
            safety = self.validate(request, plan, policy)
            agent_trace.append({
                "agent": "SafetyApprovalAgent",
                "status": "complete" if safety["allowed"] else "blocked",
                "durationMs": int((time.perf_counter() - t4) * 1000),
                "summary": "; ".join(str(r) for r in safety["reasons"]),
            })

            before_health = {
                "availability": bool(telemetry.kubernetes.get("available", False) or telemetry.source == "sentinel-live"),
                "p95LatencyMs": telemetry.p95LatencyMs,
                "errorRate": telemetry.errorRate,
                "cpuPercent": telemetry.cpuPercent,
                "memoryPercent": telemetry.memoryPercent,
                "dbErrorRate": telemetry.dbErrorRate,
                "desiredReplicas": telemetry.kubernetes.get("desiredReplicas"),
                "availableReplicas": telemetry.kubernetes.get("availableReplicas"),
                "podSummary": telemetry.kubernetes.get("podSummary"),
            }

            recovery_initiated_at = datetime.now(timezone.utc).isoformat()
            exec_started = time.perf_counter()
            attempts: list[dict[str, object]] = []

            execution = await self.execute(request, plan, safety, simulation_active=observed.simulation_active)
            verification = await self.verify(request, telemetry, execution, safety)
            attempts.append({
                "attempt": 1,
                "action": plan["action"],
                "execution": dict(execution),
                "verification": dict(verification),
            })

            # Alternative safe recovery fallback if primary execution failed verification in live/sandbox mode
            if (
                bool(safety["allowed"])
                and not request.approval_required
                and execution.get("mode") in {"live", "sandbox"}
                and not bool(verification.get("healthy"))
            ):
                alt_action = (
                    None
                    if plan["action"] == "scale" and telemetry.kubernetes.get("desiredReplicas") == 0
                    else self._alternative_action(str(plan["action"]), policy)
                )
                if alt_action:
                    alt_plan = {
                        **plan,
                        "action": alt_action,
                        "rationale": f"Primary '{plan['action']}' did not verify healthy; trying permitted fallback '{alt_action}'.",
                    }
                    alt_safety = self.validate(request, alt_plan, policy)
                    if alt_safety["allowed"]:
                        alt_exec = await self.execute(request, alt_plan, alt_safety, simulation_active=observed.simulation_active)
                        alt_verif = await self.verify(request, telemetry, alt_exec, alt_safety)
                        attempts.append({
                            "attempt": 2,
                            "action": alt_action,
                            "execution": dict(alt_exec),
                            "verification": dict(alt_verif),
                        })
                        if alt_verif.get("healthy"):
                            plan = alt_plan
                            execution = alt_exec
                            verification = alt_verif

            recovery_completed_at = datetime.now(timezone.utc).isoformat()
            recovery_duration_ms = int((time.perf_counter() - exec_started) * 1000)

            agent_trace.append({
                "agent": "RecoveryVerificationAgent",
                "status": "complete" if verification.get("healthy") else "queued" if execution.get("mode") == "approval_required" else "blocked",
                "durationMs": recovery_duration_ms,
                "summary": "; ".join(str(d) for d in verification.get("details", [])),
            })

            after_health = verification.get("afterHealth") or before_health
            report = self.report(request, root_cause, plan, safety, verification, diagnosis=diagnosis)
            escalation = await self.escalate_if_needed(request, safety, execution, verification, report)
            blast_radius = resolve_blast_radius(request.service)
            evidence_items = self._build_evidence_items(request, observed, anomalies)
            critique_note = self._build_critique_note(diagnosis, safety, observed, blast_radius)

            return {
                "rootCause": root_cause,
                "confidence": diagnosis.confidence,
                "evidence": evidence,
                "evidenceItems": evidence_items,
                "critiqueNote": critique_note,
                "sanitization": observed.sanitization,
                "telemetry": asdict(telemetry),
                "anomalies": [a.as_dict() for a in anomalies],
                "blastRadius": blast_radius,
                "diagnosis": diagnosis.as_dict(),
                "plan": plan,
                "safety": safety,
                "execution": execution,
                "verification": verification,
                "recoveryTiming": {
                    "initiatedAt": recovery_initiated_at,
                    "completedAt": recovery_completed_at,
                    "durationMs": recovery_duration_ms,
                    "totalWorkflowMs": int((time.perf_counter() - started_perf) * 1000),
                },
                "beforeHealth": before_health,
                "afterHealth": after_health,
                "attempts": attempts,
                "agents": agent_trace,
                "observability": observed.observability.as_dict() if observed.observability else None,
                "report": report,
                "escalation": escalation.as_dict(),
            }

    @staticmethod
    def _alternative_action(primary: str, policy: dict[str, object] | None) -> Action | None:
        order: list[Action] = ["restart", "rollback", "scale"]
        allowed = set(policy.get("allowedActions", [])) if policy else {"scale", "restart", "rollback"}
        for candidate in order:
            if candidate != primary and candidate in allowed:
                return candidate
        return None

    @staticmethod
    def _build_evidence_items(
        request: InvestigationInput,
        observed: ObservedContext,
        anomalies: list[AnomalySignal],
    ) -> list[dict[str, str]]:
        """Compile indexed evidence citations (EV-01, EV-02, ...) for RCA grounding."""
        items: list[dict[str, str]] = []
        snap = observed.snapshot
        if snap.traceCount > 0:
            items.append({
                "id": f"EV-{len(items) + 1:02d}",
                "kind": "telemetry",
                "source": "sentinel-live",
                "query": f"service={request.service} rolling-slo",
                "observed": f"p95={snap.p95LatencyMs}ms, err={snap.errorRate}%, cpu={snap.cpuPercent}%, mem={snap.memoryPercent}%, reqs={snap.traceCount}",
            })
        if snap.kubernetes.get("available"):
            items.append({
                "id": f"EV-{len(items) + 1:02d}",
                "kind": "kubernetes",
                "source": f"ns/{request.namespace}",
                "query": f"deployment/{request.service}",
                "observed": f"ready={snap.kubernetes.get('availableReplicas')}/{snap.kubernetes.get('desiredReplicas')}, pods={snap.kubernetes.get('podSummary') or 'ok'}",
            })
        if observed.observability and observed.observability.prometheus_available:
            items.append({
                "id": f"EV-{len(items) + 1:02d}",
                "kind": "observability",
                "source": "prometheus+loki+tempo",
                "query": f"up/red/logs({request.service})",
                "observed": "; ".join(observed.observability.summary_lines())[:220],
            })
        for anom in anomalies[:2]:
            items.append({
                "id": f"EV-{len(items) + 1:02d}",
                "kind": "anomaly",
                "source": anom.detection_type,
                "query": anom.metric,
                "observed": anom.detail[:200],
            })
        shield = observed.sanitization or {}
        if shield.get("redactedCount") or shield.get("blockedCount"):
            items.append({
                "id": f"EV-{len(items) + 1:02d}",
                "kind": "security-shield",
                "source": "log-sanitizer",
                "query": "pii+injection-scan",
                "observed": f"Redacted {shield.get('redactedCount', 0)} sensitive item(s); blocked {shield.get('blockedCount', 0)} suspicious log line(s).",
            })
        return items

    @staticmethod
    def _build_critique_note(
        diagnosis: DiagnosisResult,
        safety: dict[str, object],
        observed: ObservedContext,
        blast_radius: dict[str, object],
    ) -> str:
        """Produce a second-pass self-critique note verifying confidence, safety, and hygiene."""
        affected = ", ".join(str(s) for s in (blast_radius.get("affectedServices") or [])) or "single service"
        shield = observed.sanitization or {}
        shield_note = (
            f" Privacy shield quarantined {shield.get('blockedCount', 0)} injection line(s) and redacted {shield.get('redactedCount', 0)} secret/PII item(s)."
            if (shield.get("blockedCount") or shield.get("redactedCount"))
            else ""
        )
        safety_note = "Policy gate approved bounded action." if safety.get("allowed") else f"Policy gate halted execution: {'; '.join(str(r) for r in safety.get('reasons', []))}."
        return (
            f"Second-pass check ({diagnosis.mode}): confidence={round(diagnosis.confidence * 100)}% "
            f"(gap={diagnosis.confidence_gap:.2f}), blast radius=[{affected}]. {safety_note}{shield_note}"
        )

    async def load_policy(self, request: InvestigationInput) -> dict[str, object] | None:
        reader = getattr(self.kubernetes, "remediation_policy", None)
        if reader is None:
            return None
        return await reader(request.namespace, request.service)

    async def observe(self, request: InvestigationInput) -> tuple[TelemetrySnapshot, str]:
        observed = await self.observe_context(request)
        return observed.snapshot, observed.mcp_detail

    async def observe_context(self, request: InvestigationInput) -> ObservedContext:
        with tracer.start_as_current_span("sentinel.agent.observe") as span:
            probe, kubernetes, live, obs_evidence = await asyncio.gather(
                self.mcp_client.probe(),
                self.kubernetes.inspect(request.namespace, request.service),
                self.live_telemetry.get_service(request.service),
                self.observability.gather_incident_evidence(request.service, request.namespace),
            )
            mcp_context: list[dict[str, Any]] = []
            if probe.connected and (probe.tool_schemas or probe.session_id):
                mcp_context = await self.mcp_client.gather_telemetry_context(request.service, request.namespace, probe)
            if obs_evidence.prometheus_available or obs_evidence.loki_available or obs_evidence.tempo_available:
                mcp_context.append({"tool": "observability_stack", "result": obs_evidence.as_dict()})
            span.set_attribute("sentinel.mcp.connected", probe.connected)
            span.set_attribute("sentinel.mcp.tool_count", len(probe.tools))
            span.set_attribute("sentinel.kubernetes.available", kubernetes.available)
            span.set_attribute("sentinel.prometheus.available", obs_evidence.prometheus_available)
            span.set_attribute("sentinel.loki.available", obs_evidence.loki_available)
            span.set_attribute("sentinel.tempo.available", obs_evidence.tempo_available)
            prom_metrics = obs_evidence.metrics
            source: Literal["sentinel-live", "unavailable"] = (
                "sentinel-live" if (live or (obs_evidence.prometheus_available and bool(prom_metrics))) else "unavailable"
            )
            raw_combined_logs = [*(live.logs if live else []), *[f"[loki] {line}" for line in obs_evidence.logs[:8]]]
            cleaned_logs_res = clean_logs(raw_combined_logs)
            combined_logs = cleaned_logs_res["lines"]
            k8s_dict = kubernetes.as_dict()
            raw_tail = str(k8s_dict.get("logTail") or "")
            cleaned_tail, tail_shield = clean_text(raw_tail)
            if raw_tail:
                k8s_dict["logTail"] = cleaned_tail
            sanitization_summary = {
                "redactedCount": int(cleaned_logs_res["redactedCount"]) + int(tail_shield["redactedCount"]),
                "blockedCount": int(cleaned_logs_res["blockedCount"]) + int(tail_shield["blockedCount"]),
                "suspiciousMarker": bool(cleaned_logs_res["suspiciousMarker"] or tail_shield["suspiciousMarker"]),
                "blockedSamples": [*cleaned_logs_res["blockedSamples"], *tail_shield["blockedSamples"]][:5],
            }
            snapshot = TelemetrySnapshot(
                live.error_rate if live else round(float(prom_metrics.get("errorRatePercent", 0.0)), 2),
                live.latency_ms if live else int(round(float(prom_metrics.get("p95LatencyMs", 0.0)))),
                live.cpu_percent if (live and live.cpu_percent > 0) else round(min(100.0, float(prom_metrics.get("podCpuCores", 0.0)) * 100.0), 2),
                live.request_count if live else (1 if obs_evidence.prometheus_available and prom_metrics.get("rps", 0.0) > 0 else 0),
                source,
                k8s_dict,
                memoryPercent=live.memory_percent if live else 0.0,
                dbErrorRate=live.db_error_rate if live else 0.0,
                rps=live.rps if (live and live.rps > 0) else round(float(prom_metrics.get("rps", 0.0)), 2),
            )
            agent_stage_counter.add(1, {"sentinel.agent.stage": "observe", "sentinel.mcp.connected": probe.connected})
            record_agent_stage("observe")
            obs_status = "; ".join(obs_evidence.summary_lines())
            detail = (
                f"{probe.detail}; discovered tools: {', '.join(probe.tools[:5]) or 'none'}; "
                f"Kubernetes: {kubernetes.detail}; "
                f"Live telemetry: {live.health if live else 'not yet available'}; "
                f"{obs_status}"
            )
            return ObservedContext(
                snapshot=snapshot,
                mcp_detail=detail,
                mcp_probe=probe,
                mcp_context=mcp_context,
                series=live.series if live else {},
                logs=combined_logs,
                recent_deploys=live.recent_deploys if live else [],
                historical_incidents=live.historical_incidents if live else [],
                simulation_active=request.simulation_active or (live.simulation_active if live else False),
                observability=obs_evidence,
                sanitization=sanitization_summary,
            )

    def detect_anomalies(self, observed: ObservedContext) -> list[AnomalySignal]:
        snap = observed.snapshot
        if snap.source != "sentinel-live":
            return []
        return analyze_telemetry_anomalies(
            series_by_metric=observed.series,
            current_metrics={
                "p95LatencyMs": float(snap.p95LatencyMs),
                "errorRate": float(snap.errorRate),
                "cpuPercent": float(snap.cpuPercent),
                "memoryPercent": float(snap.memoryPercent),
                "dbErrorRate": float(snap.dbErrorRate),
            },
        )

    def investigate(self, request: InvestigationInput, telemetry: TelemetrySnapshot, mcp_detail: str) -> tuple[str, list[str]]:
        with tracer.start_as_current_span("sentinel.agent.investigate"):
            agent_stage_counter.add(1, {"sentinel.agent.stage": "investigate"})
            record_agent_stage("investigate")
            kubernetes_issue = str(telemetry.kubernetes.get("issue") or "")
            root = kubernetes_issue or (
                f"Live ride telemetry reports p95 latency {telemetry.p95LatencyMs} ms and error rate {telemetry.errorRate}%"
                if telemetry.traceCount
                else "No recent live telemetry was available for the affected service"
            )
            evidence = [mcp_detail]
            if telemetry.traceCount:
                evidence.insert(0, f"p95 latency is {telemetry.p95LatencyMs} ms across {telemetry.traceCount} recent requests")
                evidence.insert(1, f"error rate is {telemetry.errorRate}%")
            if telemetry.cpuPercent > 0 or telemetry.memoryPercent > 0:
                evidence.append(f"Resource utilization: CPU {telemetry.cpuPercent}%, Memory {telemetry.memoryPercent}%, DB error rate {telemetry.dbErrorRate}%")
            if telemetry.kubernetes.get("podSummary"):
                evidence.append(f"Kubernetes pod state: {telemetry.kubernetes['podSummary']}")
            if telemetry.kubernetes.get("logTail"):
                evidence.append(f"Kubernetes log tail: {telemetry.kubernetes['logTail']}")
            if telemetry.kubernetes.get("events"):
                evidence.append(f"Kubernetes warning events: {telemetry.kubernetes['events']}")
            return root, evidence

    async def investigate_with_diagnosis(
        self,
        request: InvestigationInput,
        observed: ObservedContext,
        policy: dict[str, object] | None = None,
        anomalies: list[AnomalySignal] | None = None,
    ) -> tuple[DiagnosisResult, list[str]]:
        telemetry = observed.snapshot
        with tracer.start_as_current_span("sentinel.agent.investigate") as span:
            _, evidence = self.investigate(request, telemetry, observed.mcp_detail)
            for item in observed.mcp_context:
                evidence.append(f"SigNoz MCP {item['tool']}: {item['result']}")
            for anom in anomalies or []:
                evidence.append(f"[{anom.detection_type}] {anom.detail}")
            if observed.observability:
                for line in observed.observability.summary_lines():
                    evidence.append(line)
                if observed.observability.trace_ids:
                    evidence.append(f"Correlated trace IDs: {', '.join(observed.observability.trace_ids[:5])}")
            for line in observed.logs[:5]:
                evidence.append(f"App log: {line}")

            diagnosis = await self.diagnosis_engine.diagnose(
                incident_id=request.incident_id,
                service=request.service,
                namespace=request.namespace,
                severity=request.severity,
                signal=request.signal,
                telemetry_source=telemetry.source,
                error_rate=telemetry.errorRate,
                p95_latency_ms=telemetry.p95LatencyMs,
                trace_count=telemetry.traceCount,
                cpu_percent=telemetry.cpuPercent,
                memory_percent=telemetry.memoryPercent,
                db_error_rate=telemetry.dbErrorRate,
                kubernetes=telemetry.kubernetes,
                mcp_detail=observed.mcp_detail,
                mcp_context=observed.mcp_context,
                logs=observed.logs,
                recent_deploys=observed.recent_deploys,
                historical_incidents=observed.historical_incidents,
                anomalies=[a.as_dict() for a in (anomalies or [])],
                policy=policy,
                use_llm=request.use_llm,
                iteration=1,
            )

            if diagnosis.needs_more_evidence and diagnosis.confidence < 0.6 and request.use_llm:
                extra_context = list(observed.mcp_context)
                if observed.mcp_probe.connected and not extra_context and (observed.mcp_probe.tool_schemas or observed.mcp_probe.session_id):
                    extra_context = await self.mcp_client.gather_telemetry_context(
                        request.service, request.namespace, observed.mcp_probe
                    )
                diagnosis = await self.diagnosis_engine.diagnose(
                    incident_id=request.incident_id,
                    service=request.service,
                    namespace=request.namespace,
                    severity=request.severity,
                    signal=request.signal,
                    telemetry_source=telemetry.source,
                    error_rate=telemetry.errorRate,
                    p95_latency_ms=telemetry.p95LatencyMs,
                    trace_count=telemetry.traceCount,
                    cpu_percent=telemetry.cpuPercent,
                    memory_percent=telemetry.memoryPercent,
                    db_error_rate=telemetry.dbErrorRate,
                    kubernetes=telemetry.kubernetes,
                    mcp_detail=observed.mcp_detail,
                    mcp_context=extra_context,
                    logs=observed.logs,
                    recent_deploys=observed.recent_deploys,
                    historical_incidents=observed.historical_incidents,
                    anomalies=[a.as_dict() for a in (anomalies or [])],
                    policy=policy,
                    use_llm=request.use_llm,
                    iteration=2,
                )

            if diagnosis.mode in {"gemini", "genai", "genai-fallback"}:
                evidence.append(
                    f"{diagnosis.provider or 'GenAI'} diagnosis ({diagnosis.model}): {diagnosis.hypothesis} "
                    f"[confidence={diagnosis.confidence:.2f}, gap={diagnosis.confidence_gap:.2f}]"
                )
            elif diagnosis.fallback_reason:
                evidence.append(f"GenAI unavailable ({diagnosis.fallback_reason}); used deterministic diagnosis.")

            span.set_attribute("sentinel.diagnosis.mode", diagnosis.mode)
            span.set_attribute("sentinel.diagnosis.confidence", diagnosis.confidence)
            span.set_attribute("sentinel.diagnosis.inconclusive", diagnosis.inconclusive)
            span.set_attribute("sentinel.diagnosis.overrode_prior", diagnosis.overrode_prior)
            span.set_attribute("sentinel.diagnosis.iterations", diagnosis.iterations)
            if diagnosis.model:
                span.set_attribute("sentinel.diagnosis.model", diagnosis.model)
            return diagnosis, evidence

    def plan(
        self,
        request: InvestigationInput,
        telemetry: TelemetrySnapshot,
        root_cause: str,
        policy: dict[str, object] | None = None,
        diagnosis: DiagnosisResult | None = None,
    ) -> dict[str, object]:
        with tracer.start_as_current_span("sentinel.agent.plan"):
            agent_stage_counter.add(1, {"sentinel.agent.stage": "plan"})
            unavailable_replicas = telemetry.kubernetes.get("issue")
            pod_summary = str(telemetry.kubernetes.get("podSummary") or "")
            log_tail = str(telemetry.kubernetes.get("logTail") or "")
            if "CrashLoopBackOff" in pod_summary or "intentional startup fault" in log_tail:
                action: Action = "rollback"
            elif telemetry.kubernetes.get("available") and telemetry.kubernetes.get("desiredReplicas") == 0:
                action = "scale"
            elif diagnosis and diagnosis.recommended_action in SAFE_ACTIONS:
                action = diagnosis.recommended_action  # type: ignore[assignment]
            elif (
                unavailable_replicas
                or telemetry.errorRate >= float(os.getenv("SENTINEL_ERROR_RATE_SLO", "5"))
                or telemetry.p95LatencyMs >= int(os.getenv("SENTINEL_P95_SLO_MS", "2500"))
            ):
                action = "scale"
            else:
                action = "restart"

            allowed_actions = set(policy.get("allowedActions", [])) if policy else SAFE_ACTIONS - {"none"}
            policy_blocked = False
            if action != "none" and action not in allowed_actions:
                action = "none"
                policy_blocked = True

            recovery_replicas = int(os.getenv("SENTINEL_RECOVERY_REPLICAS", "4"))
            minimum = int(policy.get("minReplicas") or 1) if policy else 1
            maximum = int(policy.get("maxReplicas") or 10) if policy else 10
            recovery_replicas = min(max(recovery_replicas, minimum), maximum)

            if action == "none":
                if policy_blocked:
                    rationale = f"The applicable RemediationPolicy does not permit the suggested action for {request.service}"
                elif diagnosis and diagnosis.inconclusive:
                    rationale = "Evidence is inconclusive; Sentinel recommends gathering additional telemetry before remediating."
                elif diagnosis and diagnosis.reasoning:
                    rationale = diagnosis.reasoning
                else:
                    rationale = f"No safe automated Kubernetes action addresses the diagnosed root cause for {request.service}."
            elif diagnosis and diagnosis.mode in {"gemini", "genai", "genai-fallback"} and diagnosis.reasoning:
                rationale = diagnosis.reasoning
            elif action == "rollback":
                rationale = "Revert the deployment to its last healthy Kubernetes revision after a crash-loop rollout"
            elif action == "scale":
                rationale = "Add bounded capacity while the connection pool recovers"
            else:
                rationale = root_cause

            return {
                "action": action,
                "target": request.service,
                "rationale": rationale,
                "estimatedSuccess": round(max(0.5, min(0.95, diagnosis.confidence if diagnosis else 0.88)), 2),
                "replicas": recovery_replicas if action == "scale" else None,
                "policyName": policy.get("name") if policy else None,
            }

    def validate(self, request: InvestigationInput, plan: dict[str, object], policy: dict[str, object] | None = None) -> dict[str, object]:
        with tracer.start_as_current_span("sentinel.agent.validate") as span:
            reasons: list[str] = []
            action = str(plan["action"])
            allowed_namespaces = {ns.strip() for ns in os.getenv("SENTINEL_ALLOWED_NAMESPACES", "demo,staging").split(",") if ns.strip()}
            if os.getenv("PRODUCTION_FREEZE", "false").lower() == "true":
                reasons.append("Production freeze is active")
            if request.kill_switch:
                reasons.append("Emergency Kill Switch is active; all automated remediation is halted")
            if request.actor_role == "viewer":
                reasons.append("Viewer role is read-only and cannot authorize recovery actions")
            if action not in SAFE_ACTIONS:
                reasons.append("Action is not on the remediation allowlist")
            if action == "none":
                reasons.append("No remediation action was selected or permitted by the applicable policy")
            if policy and action not in set(policy.get("allowedActions", [])):
                reasons.append(f"Action is not permitted by RemediationPolicy '{policy.get('name', 'unknown')}'")
            if request.namespace in FORBIDDEN_NAMESPACES:
                reasons.append(f"Namespace '{request.namespace}' is restricted and cannot be targeted by automated remediation")
            elif request.namespace not in allowed_namespaces:
                reasons.append(f"Namespace '{request.namespace}' is outside the executor scope")
            if not IDENTIFIER.fullmatch(request.service):
                reasons.append("Service target contains an unsafe identifier")
            replicas = plan.get("replicas")
            min_rep = max(1, int(policy.get("minReplicas") or 1)) if policy else 1
            max_rep = min(10, int(policy.get("maxReplicas") or 10)) if policy else 10
            if action == "scale":
                if min_rep > max_rep:
                    reasons.append(f"Invalid RemediationPolicy replica bounds ({min_rep}-{max_rep})")
                elif not isinstance(replicas, int) or replicas < min_rep or replicas > max_rep:
                    reasons.append(f"Scale replica count {replicas} is outside the policy boundary ({min_rep}-{max_rep})")
            loop_key = f"{request.namespace}/{request.service}"
            within_budget, count = self.loop_guard.allow(loop_key)
            if not within_budget:
                reasons.append(f"Recovery loop guard triggered ({count} attempts in window); human intervention required")
            allowed = not reasons
            span.set_attribute("sentinel.remediation.allowed", allowed)
            if not allowed:
                safety_rejection_counter.add(1, {"sentinel.remediation.action": action})
                record_safety_rejection()
            agent_stage_counter.add(1, {"sentinel.agent.stage": "validate", "sentinel.remediation.allowed": allowed})
            record_agent_stage("validate", "allowed" if allowed else "blocked")
            return {"allowed": allowed, "reasons": reasons or ["Scoped, reversible remediation passed policy"]}

    async def execute(
        self,
        request: InvestigationInput,
        plan: dict[str, object],
        safety: dict[str, object],
        *,
        simulation_active: bool = False,
    ) -> dict[str, object]:
        action = str(plan["action"])
        with tracer.start_as_current_span("sentinel.agent.execute", attributes={"sentinel.remediation.action": action}):
            agent_stage_counter.add(1, {"sentinel.agent.stage": "execute", "sentinel.remediation.action": action})
            record_agent_stage("execute", action)
            if not bool(safety["allowed"]):
                return {"mode": "blocked", "success": False, "outcome": "No command executed: safety policy blocked the plan"}
            if request.approval_required:
                return {
                    "mode": "approval_required",
                    "success": False,
                    "outcome": f"Plan is awaiting an operator approval before kubectl {action} can run",
                }
            loop_key = f"{request.namespace}/{request.service}"
            mode = os.getenv("EXECUTION_MODE", "simulate")
            kubectl_enabled = os.getenv("KUBECTL_ENABLED", "false").lower() == "true"
            if mode == "live" and kubectl_enabled:
                self.loop_guard.record(loop_key)
                command = self._kubectl_args(action, request, plan)
                result = await self.kubernetes.run(*command[1:])
                if not result.ok:
                    return {"mode": "live", "success": False, "outcome": f"kubectl failed safely: {result.stderr[:300]}"}
                return {"mode": "live", "success": True, "outcome": result.stdout.strip() or "kubectl command completed"}

            if simulation_active:
                self.loop_guard.record(loop_key)
                healed = await self.live_telemetry.heal_simulation(request.service, action, request.incident_id)
                if healed:
                    return {
                        "mode": "sandbox",
                        "success": True,
                        "outcome": f"Executed bounded {action} in authorized test sandbox for {request.service} ({request.namespace})",
                    }
                return {
                    "mode": "sandbox",
                    "success": False,
                    "outcome": f"Sandbox recovery {action} could not reach simulation controller",
                }

            return {
                "mode": "simulate",
                "success": True,
                "outcome": f"Simulated kubectl {action} for {request.service} in {request.namespace}",
            }

    @staticmethod
    def _kubectl_args(action: str, request: InvestigationInput, plan: dict[str, object]) -> list[str]:
        base = ["kubectl", "-n", request.namespace]
        if action == "scale":
            return [*base, "scale", "deployment", request.service, f"--replicas={plan['replicas']}"]
        if action == "restart":
            return [*base, "rollout", "restart", f"deployment/{request.service}"]
        if action == "rollback":
            return [*base, "rollout", "undo", f"deployment/{request.service}"]
        raise ValueError("No executable command for action")

    async def verify(
        self, request: InvestigationInput, telemetry: TelemetrySnapshot, execution: dict[str, object], safety: dict[str, object]
    ) -> dict[str, object]:
        with tracer.start_as_current_span("sentinel.agent.verify"):
            agent_stage_counter.add(1, {"sentinel.agent.stage": "verify"})
            record_agent_stage("verify")
            if not bool(safety["allowed"]):
                return {"healthy": False, "simulated": False, "details": ["No verification was permitted because policy blocked remediation."]}
            if execution["mode"] == "approval_required":
                return {
                    "healthy": False,
                    "simulated": False,
                    "details": ["Verification is queued until an authorized operator approves the scoped remediation plan."],
                }
            if execution["mode"] == "simulate":
                return {
                    "healthy": False,
                    "simulated": True,
                    "details": ["Simulation completed. No live Kubernetes or SigNoz recovery verification was performed."],
                }
            if not bool(execution["success"]):
                return {"healthy": False, "simulated": False, "details": [str(execution["outcome"])]}

            if execution["mode"] == "sandbox":
                live = await self.live_telemetry.get_service(request.service)
                healthy = live is None or (live.health != "critical" and live.error_rate < 5.0 and live.cpu_percent < 85.0 and live.memory_percent < 85.0 and live.db_error_rate < 2.0)
                after_health = (
                    {
                        "availability": True,
                        "p95LatencyMs": live.latency_ms,
                        "errorRate": live.error_rate,
                        "cpuPercent": live.cpu_percent,
                        "memoryPercent": live.memory_percent,
                        "dbErrorRate": live.db_error_rate,
                    }
                    if live
                    else {"availability": True}
                )
                detail = (
                    f"Sandbox recovery verified: health={live.health}; p95={live.latency_ms}ms; errorRate={live.error_rate}%; CPU={live.cpu_percent}%; Mem={live.memory_percent}%."
                    if live
                    else "Sandbox recovery completed; telemetry cleared."
                )
                return {
                    "healthy": healthy,
                    "simulated": False,
                    "details": [detail],
                    "afterHealth": after_health,
                }

            rollout = await self.kubernetes.verify_rollout(request.namespace, request.service)
            await asyncio.sleep(float(os.getenv("SENTINEL_VERIFY_SETTLE_SECONDS", "20")))
            live = await self.live_telemetry.get_service(request.service)
            prom_detail: str | None = None
            if self.observability.prometheus_url:
                post_obs = await self.observability.gather_incident_evidence(request.service, request.namespace)
                prom_detail = (
                    f"Prometheus post-recovery check: {post_obs.prometheus_detail}"
                    + (
                        f" (errorRate={post_obs.metrics.get('errorRatePercent', 0)}%, p95={post_obs.metrics.get('p95LatencyMs', 0)}ms)"
                        if post_obs.prometheus_available and post_obs.metrics
                        else ""
                    )
                )
            error_slo = float(os.getenv("SENTINEL_ERROR_RATE_SLO", "5"))
            p95_slo = int(os.getenv("SENTINEL_P95_SLO_MS", "2500"))
            require_live = telemetry.source == "sentinel-live" and getattr(self.live_telemetry, "enabled", True)
            telemetry_healthy = (
                live is not None
                and live.health == "healthy"
                and live.error_rate < error_slo
                and live.latency_ms < p95_slo
                and live.cpu_percent < 90.0
                and live.memory_percent < 90.0
                and live.db_error_rate < 5.0
            ) if require_live else (
                live is None or (live.health != "critical" and live.cpu_percent < 90.0 and live.memory_percent < 90.0)
            )
            telemetry_detail = (
                "No fresh live telemetry was received after the Kubernetes rollout."
                if live is None
                else f"Live Sentinel telemetry after recovery: {live.health}; p95 {live.latency_ms} ms; error rate {live.error_rate}%; CPU {live.cpu_percent}%."
            )
            after_health = {
                "availability": bool(rollout["healthy"]),
                "p95LatencyMs": live.latency_ms if live else telemetry.p95LatencyMs,
                "errorRate": live.error_rate if live else telemetry.errorRate,
                "cpuPercent": live.cpu_percent if live else telemetry.cpuPercent,
                "memoryPercent": live.memory_percent if live else telemetry.memoryPercent,
                "dbErrorRate": live.db_error_rate if live else telemetry.dbErrorRate,
            }
            return {
                "healthy": bool(rollout["healthy"]) and telemetry_healthy,
                "simulated": False,
                "details": [
                    *[str(detail) for detail in rollout["details"]],
                    telemetry_detail,
                    *([prom_detail] if prom_detail else []),
                ],
                "afterHealth": after_health,
            }

    def report(
        self,
        request: InvestigationInput,
        root: str,
        plan: dict[str, object],
        safety: dict[str, object],
        verification: dict[str, object],
        diagnosis: DiagnosisResult | None = None,
    ) -> str:
        agent_stage_counter.add(1, {"sentinel.agent.stage": "report"})
        record_agent_stage("report")
        outcome = "recovered" if verification["healthy"] else "awaiting approval" if request.approval_required else "simulated" if verification.get("simulated") else "requires human review"
        mode_note = f" [{diagnosis.mode}{f'/{diagnosis.model}' if diagnosis.model else ''}]" if diagnosis else ""
        return (
            f"Incident {request.incident_id}{mode_note}: {root}. Sentinel selected {plan['action']} for {request.service}; "
            f"policy={'approved' if safety['allowed'] else 'rejected'} and the incident {outcome}."
        )

    async def escalate_if_needed(
        self,
        request: InvestigationInput,
        safety: dict[str, object],
        execution: dict[str, object],
        verification: dict[str, object],
        report: str,
    ) -> Escalation:
        if execution.get("mode") == "approval_required":
            return Escalation(False, False, [], ["Scoped plan is awaiting operator approval; escalation is not required yet."])
        if verification.get("simulated"):
            return Escalation(False, False, [], ["Simulation result: human escalation is not required."])
        if bool(safety["allowed"]) and bool(verification["healthy"]):
            return Escalation(False, False, [], ["Remediation verified; incident can close automatically."])
        reason = "; ".join(str(detail) for detail in verification["details"])
        return await self.notifier.escalate(request.incident_id, request.service, request.namespace, reason, report)
