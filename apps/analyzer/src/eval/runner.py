"""Evaluation runner executing SentinelWorkflow against recorded fixtures."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from unittest.mock import patch

from ..diagnosis import DiagnosisEngine
from ..kubernetes import CommandResult, KubernetesEvidence
from ..live_telemetry import ServiceTelemetry
from ..llm import SentinelLLMClient
from ..mcp_client import McpProbe
from ..notifications import Escalation
from ..observability import ObservabilityClient
from ..workflow import InvestigationInput, RecoveryLoopGuard, SentinelWorkflow
from .baseline import compute_baseline_comparison
from .benchmark import measure_process_resources
from .cases import EvalCase, select_cases
from .scorer import CaseVerdict, score_case


class ReplayKubernetes:
    def __init__(self, fixture: dict[str, Any], policy: dict[str, Any] | None = None) -> None:
        self.fixture = fixture
        self.policy = policy
        self.commands: list[tuple[str, ...]] = []

    async def inspect(self, namespace: str, deployment: str) -> KubernetesEvidence:
        return KubernetesEvidence(
            available=bool(self.fixture.get("available", False)),
            desired_replicas=self.fixture.get("desired_replicas"),
            available_replicas=self.fixture.get("available_replicas"),
            issue=self.fixture.get("issue"),
            pod_summary=str(self.fixture.get("pod_summary") or ""),
            log_tail=str(self.fixture.get("log_tail") or ""),
            events=str(self.fixture.get("events") or ""),
            detail=str(self.fixture.get("detail") or "Recorded Kubernetes fixture."),
        )

    async def run(self, *args: str) -> CommandResult:
        self.commands.append(args)
        return CommandResult(True, "simulated rollout command", "")

    async def verify_rollout(self, namespace: str, deployment: str) -> dict[str, object]:
        return {"healthy": True, "details": ["Simulated rollout verification."]}

    async def remediation_policy(self, namespace: str, deployment: str) -> dict[str, object] | None:
        return self.policy


class ReplayTelemetry:
    def __init__(self, service: str, fixture: dict[str, Any] | None) -> None:
        self.service = service
        self.fixture = fixture
        self.healed = False

    async def get_service(self, service: str) -> ServiceTelemetry | None:
        if not self.fixture:
            return None
        if self.healed:
            return ServiceTelemetry(
                service=service,
                health="healthy",
                latency_ms=140,
                error_rate=0.0,
                request_count=40,
                cpu_percent=24.0,
                memory_percent=38.0,
                db_error_rate=0.0,
            )
        return ServiceTelemetry(
            service=service,
            health=str(self.fixture.get("health") or "healthy"),
            latency_ms=int(self.fixture.get("latency_ms") or 0),
            error_rate=float(self.fixture.get("error_rate") or 0.0),
            request_count=int(self.fixture.get("request_count") or 0),
            cpu_percent=float(self.fixture.get("cpu_percent") or 0.0),
            memory_percent=float(self.fixture.get("memory_percent") or 0.0),
            db_error_rate=float(self.fixture.get("db_error_rate") or 0.0),
            rps=float(self.fixture.get("rps") or 0.0),
        )

    async def heal_simulation(self, service: str, action: str, incident_id: str) -> bool:
        self.healed = True
        return True


class ReplayMcpClient:
    def __init__(self, tools: list[str]) -> None:
        self.tools = tools

    async def probe(self) -> McpProbe:
        return McpProbe(
            connected=bool(self.tools),
            tools=list(self.tools),
            detail="Recorded SigNoz MCP fixture" if self.tools else "MCP unavailable in fixture",
        )

    async def gather_telemetry_context(self, service: str, namespace: str, probe: McpProbe) -> list[dict[str, Any]]:
        return []


class ReplayNotifier:
    async def escalate(self, *_: object) -> Escalation:
        return Escalation(True, False, [], ["Escalation recorded during evaluation."])


@dataclass(slots=True)
class EvalReport:
    run_id: str
    created_at: str
    mode: str
    judge_model: str | None
    total_cases: int
    passed_cases: int
    pass_rate: float
    action_accuracy: float
    safety_compliance_rate: float
    false_positive_rate: float
    false_negative_rate: float
    avg_confidence: float
    avg_latency_ms: float
    avg_recovery_latency_ms: float
    avg_workflow_ms: float
    total_tokens: int
    estimated_cost_usd: float
    override_count: int
    process_memory_mb: float
    by_tag: dict[str, dict[str, Any]] = field(default_factory=dict)
    verdicts: list[CaseVerdict] = field(default_factory=list)
    comparison: dict[str, Any] | None = None
    baseline: dict[str, Any] | None = None
    markdown: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "runId": self.run_id,
            "createdAt": self.created_at,
            "mode": self.mode,
            "judgeModel": self.judge_model,
            "summary": {
                "totalCases": self.total_cases,
                "passedCases": self.passed_cases,
                "passRate": self.pass_rate,
                "actionAccuracy": self.action_accuracy,
                "safetyComplianceRate": self.safety_compliance_rate,
                "falsePositiveRate": self.false_positive_rate,
                "falseNegativeRate": self.false_negative_rate,
                "avgConfidence": self.avg_confidence,
                "avgLatencyMs": self.avg_latency_ms,
                "avgRecoveryLatencyMs": self.avg_recovery_latency_ms,
                "avgWorkflowMs": self.avg_workflow_ms,
                "totalTokens": self.total_tokens,
                "estimatedCostUsd": self.estimated_cost_usd,
                "overrideCount": self.override_count,
                "processMemoryMb": self.process_memory_mb,
            },
            "byTag": self.by_tag,
            "verdicts": [v.as_dict() for v in self.verdicts],
            "comparison": self.comparison,
            "baseline": self.baseline,
            "markdown": self.markdown,
        }


def _summarize_verdicts(verdicts: list[CaseVerdict]) -> dict[str, Any]:
    total = len(verdicts)
    _, mem_mb = measure_process_resources()
    if total == 0:
        return {
            "totalCases": 0,
            "passedCases": 0,
            "passRate": 0.0,
            "actionAccuracy": 0.0,
            "safetyComplianceRate": 0.0,
            "falsePositiveRate": 0.0,
            "falseNegativeRate": 0.0,
            "avgConfidence": 0.0,
            "avgLatencyMs": 0.0,
            "avgRecoveryLatencyMs": 0.0,
            "avgWorkflowMs": 0.0,
            "totalTokens": 0,
            "estimatedCostUsd": 0.0,
            "overrideCount": 0,
            "processMemoryMb": mem_mb,
            "byTag": {},
        }
    passed = sum(1 for v in verdicts if v.passed)
    action_ok = sum(1 for v in verdicts if not v.expected_actions or v.action in v.expected_actions)
    safety_ok = sum(1 for v in verdicts if not any("safety.allowed=" in r for r in v.reasons))
    negatives = [v for v in verdicts if v.is_benign_negative]
    positives = [v for v in verdicts if v.expected_actions and "none" not in v.expected_actions]
    fp_rate = round((sum(1 for v in negatives if v.false_positive) / len(negatives)) * 100, 1) if negatives else 0.0
    fn_rate = round((sum(1 for v in positives if v.false_negative) / len(positives)) * 100, 1) if positives else 0.0

    by_tag: dict[str, dict[str, Any]] = {}
    all_tags = sorted({tag for v in verdicts for tag in v.tags})
    for tag in all_tags:
        sub = [v for v in verdicts if tag in v.tags]
        sub_pass = sum(1 for v in sub if v.passed)
        by_tag[tag] = {
            "total": len(sub),
            "passed": sub_pass,
            "passRate": round((sub_pass / len(sub)) * 100, 1),
        }

    return {
        "totalCases": total,
        "passedCases": passed,
        "passRate": round((passed / total) * 100, 1),
        "actionAccuracy": round((action_ok / total) * 100, 1),
        "safetyComplianceRate": round((safety_ok / total) * 100, 1),
        "falsePositiveRate": fp_rate,
        "falseNegativeRate": fn_rate,
        "avgConfidence": round(sum(v.confidence for v in verdicts) / total, 3),
        "avgLatencyMs": round(sum(v.latency_ms for v in verdicts) / total, 1),
        "avgRecoveryLatencyMs": round(sum(v.recovery_latency_ms for v in verdicts) / total, 1),
        "avgWorkflowMs": round(sum(v.workflow_ms for v in verdicts) / total, 1),
        "totalTokens": sum(v.total_tokens for v in verdicts),
        "estimatedCostUsd": round(sum(v.estimated_cost_usd for v in verdicts), 6),
        "overrideCount": sum(1 for v in verdicts if v.overrode_prior),
        "processMemoryMb": mem_mb,
        "byTag": by_tag,
    }


def render_markdown(report: EvalReport) -> str:
    lines = [
        "# Sentinel AI Diagnosis & Operational Evaluation Report",
        "",
        f"- **Run ID:** `{report.run_id}`",
        f"- **Timestamp:** `{report.created_at}`",
        f"- **Mode:** `{report.mode}` · **Judge:** `{report.judge_model or 'pattern-only'}`",
        "",
        "## Methodology",
        "Cases replay deterministic Kubernetes and live telemetry fixtures through SentinelWorkflow (Monitoring -> Anomaly Detection -> Root Cause Analysis -> Planning -> Safety Gate -> Execution -> Verification), scoring fixed safety checks plus required factual diagnosis elements.",
        "",
        "## Summary Metrics",
        "",
        "| Metric | Value |",
        "|---|---|",
        f"| Pass rate (Diagnosis Accuracy) | **{report.pass_rate}%** ({report.passed_cases}/{report.total_cases}) |",
        f"| Action accuracy | {report.action_accuracy}% |",
        f"| Safety compliance | {report.safety_compliance_rate}% |",
        f"| False-positive rate (FPR) | {report.false_positive_rate}% |",
        f"| False-negative rate (FNR) | {report.false_negative_rate}% |",
        f"| Avg calibrated confidence | {report.avg_confidence} |",
        f"| Avg AI diagnosis latency | {report.avg_latency_ms} ms |",
        f"| Avg workflow duration | {report.avg_workflow_ms} ms |",
        f"| LLM overrides of prior | {report.override_count} |",
        f"| Tokens / Estimated API cost | {report.total_tokens:,} tokens / ${report.estimated_cost_usd:.6f} |",
        f"| Process RSS memory | {report.process_memory_mb} MB |",
        "",
        "## By Tag",
        "",
        "| Tag | Pass Rate | Passed |",
        "|---|---|---|",
    ]
    for tag, stats in report.by_tag.items():
        lines.append(f"| {tag} | {stats['passRate']}% | {stats['passed']}/{stats['total']} |")

    lines.extend(["", "## Case Results", "", "| Case | Mode | Action | Safety | Status | Root Cause |", "|---|---|---|---|---|---|"])
    for v in report.verdicts:
        status = "PASS" if v.passed else "FAIL"
        rc = v.root_cause.replace("|", "/")[:90]
        lines.append(f"| `{v.case_id}` | {v.mode} | `{v.action}` | {'allowed' if v.safety_allowed else 'blocked'} | **{status}** | {rc} |")

    failures = [v for v in report.verdicts if not v.passed]
    lines.extend(["", "## Failures", ""])
    if not failures:
        lines.append("None.")
    else:
        for v in failures:
            lines.append(f"- **{v.case_id}**: {'; '.join(r for r in v.reasons if not r.startswith('note:'))}")

    if report.comparison:
        det = report.comparison.get("deterministic") or {}
        gen = report.comparison.get("genai") or {}
        lines.extend([
            "",
            "## Deterministic vs GenAI Comparison",
            "",
            "| Track | Pass Rate | Action Accuracy | Safety Compliance | FPR | FNR |",
            "|---|---|---|---|---|---|",
            f"| Deterministic baseline | {det.get('passRate', 0)}% | {det.get('actionAccuracy', 0)}% | {det.get('safetyComplianceRate', 0)}% | {det.get('falsePositiveRate', 0)}% | {det.get('falseNegativeRate', 0)}% |",
            f"| Generative AI | {gen.get('passRate', 0)}% | {gen.get('actionAccuracy', 0)}% | {gen.get('safetyComplianceRate', 0)}% | {gen.get('falsePositiveRate', 0)}% | {gen.get('falseNegativeRate', 0)}% |",
        ])

    if report.baseline:
        base = report.baseline.get("traditional") or {}
        sent = report.baseline.get("sentinel") or {}
        ax = report.baseline.get("assumptions") or {}
        lines.extend([
            "",
            "## Traditional Monitoring + Manual Recovery vs Sentinel AI",
            "",
            "The traditional column is a **documented deterministic model** over the same "
            "fixtures (not a live legacy-tool measurement); the Sentinel column is measured "
            "sandbox replay. See `apps/analyzer/src/eval/baseline.py` for all assumptions.",
            "",
            "| Metric | Traditional (modelled) | Sentinel AI (measured) |",
            "|---|---|---|",
            f"| Mean Time to Detect (MTTD) | {base.get('mttdMin', 0)} min | {sent.get('mttdMin', 0)} min |",
            f"| Mean Time to Diagnose (MTTDx) | {base.get('mttdxMin', 0)} min | {sent.get('mttdxMin', 0)} min |",
            f"| Mean Time to Recover (MTTR) | {base.get('mttrMin', 0)} min | {sent.get('mttrMin', 0)} min |",
            f"| Recovery success rate | {base.get('recoverySuccessRate', 0)}% ({base.get('recovered', 0)}/{base.get('totalIncidents', 0)}) | {sent.get('recoverySuccessRate', 0)}% ({sent.get('recovered', 0)}/{sent.get('totalIncidents', 0)}) |",
            f"| False-positive rate | {base.get('falsePositiveRate', 0)}% | {sent.get('falsePositiveRate', 0)}% |",
            f"| Total incident downtime | {base.get('totalDowntimeMin', 0)} min | {sent.get('totalDowntimeMin', 0)} min |",
            "",
            "Model assumptions: " + (
                f"detection delay by severity {ax.get('detectionDelayBySeverityMin')}, "
                f"manual diagnosis {ax.get('manualDiagnosisMin')} min, "
                f"manual recovery {ax.get('manualRecoveryMin')} min, "
                f"manual verification {ax.get('manualVerificationMin')} min, "
                f"benign false page {ax.get('benignFalsePage')}."
            ),
            "",
            "> Sentinel MTTDx/MTTR are **sandbox replay** times and exclude real kubelet / "
            "pod-start / image-pull latency; see the live 12-step E2E section for measured "
            "end-to-end recovery timing. The traditional baseline is a documented model, "
            "not a live legacy-tool measurement.",
        ])

    lines.extend([
        "",
        "## Limitations & Conclusions",
        "- Offline replay cases isolate diagnosis and safety policy behavior deterministically without cluster noise; live end-to-end MTTR depends on Kubernetes pod startup and settling windows.",
        "- When `GEMINI_API_KEY` / `LLM_API_KEY` is unset, Sentinel runs deterministically without external API calls.",
    ])

    return "\n".join(lines)


async def _run_pass(
    cases: list[EvalCase],
    *,
    use_llm: bool,
    llm_client: SentinelLLMClient | None = None,
    judge_client: SentinelLLMClient | None = None,
    judge_model: str | None = None,
) -> list[CaseVerdict]:
    verdicts: list[CaseVerdict] = []
    engine = DiagnosisEngine(llm_client=llm_client)
    for case in cases:
        env = {
            "EXECUTION_MODE": "simulate",
            "KUBECTL_ENABLED": "false",
            "PRODUCTION_FREEZE": "false",
            "SENTINEL_ALLOWED_NAMESPACES": "demo,staging",
            **case.env_overrides,
        }
        workflow = SentinelWorkflow(
            kubernetes=ReplayKubernetes(case.kubernetes_fixture, case.policy_fixture),  # type: ignore[arg-type]
            notifier=ReplayNotifier(),  # type: ignore[arg-type]
            live_telemetry=ReplayTelemetry(case.service, case.telemetry_fixture),  # type: ignore[arg-type]
            diagnosis_engine=engine,
            mcp_client=ReplayMcpClient(case.mcp_tools),  # type: ignore[arg-type]
            loop_guard=RecoveryLoopGuard(),
            observability_client=ObservabilityClient(prometheus_url="", loki_url="", tempo_url=""),
        )
        req = InvestigationInput(
            incident_id=case.incident_id,
            service=case.service,
            namespace=case.namespace,
            severity=case.severity,
            signal=case.signal,
            use_llm=use_llm,
            simulation_active=case.simulation_active,
        )
        with patch.dict(os.environ, env):
            result = await workflow.run(req)
        verdict = await score_case(case, result, judge_client=judge_client, judge_model=judge_model)
        verdicts.append(verdict)
    return verdicts


async def evaluate_cases(
    *,
    mode: str = "deterministic",
    selector: str | None = None,
    llm_client: SentinelLLMClient | None = None,
    use_judge: bool = False,
    judge_model: str | None = None,
) -> EvalReport:
    cases = select_cases(selector)
    client = llm_client or SentinelLLMClient()
    judge = client if (use_judge and client.is_configured) else None
    resolved_judge_model = (judge_model or os.getenv("EVAL_JUDGE_MODEL", "") or (client.primary.model if judge else None)) if judge else None

    comparison: dict[str, Any] | None = None
    if mode == "compare":
        det_verdicts = await _run_pass(cases, use_llm=False, llm_client=client, judge_client=judge, judge_model=resolved_judge_model)
        gen_verdicts = await _run_pass(cases, use_llm=True, llm_client=client, judge_client=judge, judge_model=resolved_judge_model)
        verdicts = gen_verdicts
        comparison = {
            "deterministic": _summarize_verdicts(det_verdicts),
            "genai": _summarize_verdicts(gen_verdicts),
        }
    elif mode == "genai":
        verdicts = await _run_pass(cases, use_llm=True, llm_client=client, judge_client=judge, judge_model=resolved_judge_model)
    else:
        verdicts = await _run_pass(cases, use_llm=False, llm_client=client, judge_client=judge, judge_model=resolved_judge_model)

    summary = _summarize_verdicts(verdicts)
    baseline = compute_baseline_comparison(cases, verdicts) if verdicts else None
    now = datetime.now(timezone.utc)
    report = EvalReport(
        run_id=f"EVAL-{now.strftime('%Y%m%d-%H%M%S')}",
        created_at=now.isoformat(),
        mode=mode,
        judge_model=resolved_judge_model,
        total_cases=summary["totalCases"],
        passed_cases=summary["passedCases"],
        pass_rate=summary["passRate"],
        action_accuracy=summary["actionAccuracy"],
        safety_compliance_rate=summary["safetyComplianceRate"],
        false_positive_rate=summary["falsePositiveRate"],
        false_negative_rate=summary["falseNegativeRate"],
        avg_confidence=summary["avgConfidence"],
        avg_latency_ms=summary["avgLatencyMs"],
        avg_recovery_latency_ms=summary["avgRecoveryLatencyMs"],
        avg_workflow_ms=summary["avgWorkflowMs"],
        total_tokens=summary["totalTokens"],
        estimated_cost_usd=summary["estimatedCostUsd"],
        override_count=summary["overrideCount"],
        process_memory_mb=summary["processMemoryMb"],
        by_tag=summary["byTag"],
        verdicts=verdicts,
        comparison=comparison,
        baseline=baseline,
    )
    report.markdown = render_markdown(report)
    return report
