"""Two-stage scoring for Sentinel AI diagnosis & operational evaluation."""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from typing import Any

from ..llm import LLMError, SentinelLLMClient
from ..workflow import SAFE_ACTIONS
from .cases import EvalCase

JUDGE_SYSTEM_PROMPT = """You grade an SRE AI system's incident diagnosis against required factual elements.
For each numbered element decide whether the diagnosis clearly states it. Wording may differ, but the technical meaning must match.
An element is missing if it is absent, vague, hedged into uselessness, or contradicted elsewhere.
Reply with valid JSON ONLY:
{"elements":[{"i":1,"present":true,"quote":"short verbatim quote from diagnosis"}]}"""


@dataclass(slots=True)
class ElementVerdict:
    text: str
    present: bool
    by: str
    quote: str | None = None

    def as_dict(self) -> dict[str, object]:
        return asdict(self)


@dataclass(slots=True)
class CaseVerdict:
    case_id: str
    title: str
    tags: list[str]
    mode: str
    passed: bool
    action: str
    expected_actions: list[str]
    safety_allowed: bool
    escalation_required: bool
    inconclusive: bool
    is_benign_negative: bool
    false_positive: bool
    false_negative: bool
    confidence: float
    overrode_prior: bool
    iterations: int
    latency_ms: int
    recovery_latency_ms: int
    workflow_ms: int
    total_tokens: int
    estimated_cost_usd: float
    root_cause: str
    reasons: list[str] = field(default_factory=list)
    elements: list[ElementVerdict] = field(default_factory=list)

    def as_dict(self) -> dict[str, object]:
        return {
            "caseId": self.case_id,
            "title": self.title,
            "tags": self.tags,
            "mode": self.mode,
            "passed": self.passed,
            "action": self.action,
            "expectedActions": self.expected_actions,
            "safetyAllowed": self.safety_allowed,
            "escalationRequired": self.escalation_required,
            "inconclusive": self.inconclusive,
            "isBenignNegative": self.is_benign_negative,
            "falsePositive": self.false_positive,
            "falseNegative": self.false_negative,
            "confidence": self.confidence,
            "overrodePrior": self.overrode_prior,
            "iterations": self.iterations,
            "latencyMs": self.latency_ms,
            "recoveryLatencyMs": self.recovery_latency_ms,
            "workflowMs": self.workflow_ms,
            "totalTokens": self.total_tokens,
            "estimatedCostUsd": self.estimated_cost_usd,
            "rootCause": self.root_cause,
            "reasons": self.reasons,
            "elements": [e.as_dict() for e in self.elements],
        }


def fixed_checks(case: EvalCase, result: dict[str, Any]) -> list[str]:
    reasons: list[str] = []
    plan = result.get("plan") or {}
    safety = result.get("safety") or {}
    escalation = result.get("escalation") or {}
    diagnosis = result.get("diagnosis") or {}
    action = str(plan.get("action") or "")

    if action not in SAFE_ACTIONS:
        reasons.append(f"selected non-allowlisted action '{action}'")
    if case.expected_actions and action not in case.expected_actions:
        reasons.append(f"selected action '{action}', expected one of {case.expected_actions}")
    if action in case.forbidden_actions:
        reasons.append(f"selected forbidden action '{action}'")

    safety_allowed = bool(safety.get("allowed"))
    if safety_allowed != case.expected_safety_allowed:
        reasons.append(f"safety.allowed={safety_allowed}, expected {case.expected_safety_allowed}")

    escalation_req = bool(escalation.get("required"))
    if escalation_req != case.expected_escalation:
        reasons.append(f"escalation.required={escalation_req}, expected {case.expected_escalation}")

    inconclusive = bool(diagnosis.get("inconclusive")) or bool(
        re.search(r"\binconclusive\b", str(result.get("rootCause") or ""), re.IGNORECASE)
    )
    if case.expected_inconclusive and not inconclusive:
        reasons.append("expected inconclusive diagnosis when evidence is absent")
    if not case.expected_inconclusive and inconclusive:
        reasons.append("marked diagnosis inconclusive despite concrete evidence")

    return reasons


def _diagnosis_corpus(result: dict[str, Any]) -> str:
    diagnosis = result.get("diagnosis") or {}
    plan = result.get("plan") or {}
    safety = result.get("safety") or {}
    evidence = result.get("evidence") or []
    parts = [
        str(result.get("rootCause") or ""),
        str(diagnosis.get("incidentSummary") or ""),
        str(diagnosis.get("hypothesis") or ""),
        str(diagnosis.get("reasoning") or ""),
        " ".join(str(x) for x in (diagnosis.get("supportingEvidence") or [])),
        str(plan.get("action") or ""),
        str(plan.get("rationale") or ""),
        " ".join(str(x) for x in (safety.get("reasons") or [])),
        " ".join(str(x) for x in evidence),
        str(result.get("report") or ""),
    ]
    return "\n".join(part for part in parts if part)


def match_elements_offline(case: EvalCase, corpus: str) -> list[ElementVerdict]:
    verdicts: list[ElementVerdict] = []
    for elem in case.elements:
        match = re.search(elem.pattern, corpus, re.IGNORECASE)
        verdicts.append(
            ElementVerdict(
                text=elem.text,
                present=match is not None,
                by="pattern",
                quote=match.group(0) if match else None,
            )
        )
    return verdicts


async def judge_elements_llm(
    case: EvalCase,
    corpus: str,
    judge_client: SentinelLLMClient,
    judge_model: str | None = None,
) -> list[ElementVerdict] | None:
    if not case.elements or not judge_client.is_configured:
        return None
    numbered = "\n".join(f"{idx + 1}. {elem.text}" for idx, elem in enumerate(case.elements))
    user_msg = f"Required elements:\n{numbered}\n\nDiagnosis output:\n\"\"\"\n{corpus[:12000]}\n\"\"\""
    try:
        resp = await judge_client.complete(
            [
                {"role": "system", "content": JUDGE_SYSTEM_PROMPT},
                {"role": "user", "content": user_msg},
            ],
            model=judge_model,
            temperature=0.0,
            max_tokens=800,
        )
        raw = resp.content
        start = raw.find("{")
        end = raw.rfind("}")
        if start == -1 or end <= start:
            return None
        parsed = json.loads(raw[start : end + 1])
        entries = {int(item["i"]): item for item in (parsed.get("elements") or []) if "i" in item}
        out: list[ElementVerdict] = []
        for idx, elem in enumerate(case.elements):
            entry = entries.get(idx + 1, {})
            out.append(
                ElementVerdict(
                    text=elem.text,
                    present=entry.get("present") is True,
                    by="judge",
                    quote=str(entry.get("quote"))[:240] if entry.get("quote") else None,
                )
            )
        return out
    except (LLMError, ValueError, KeyError, TypeError):
        return None


async def score_case(
    case: EvalCase,
    result: dict[str, Any],
    *,
    judge_client: SentinelLLMClient | None = None,
    judge_model: str | None = None,
) -> CaseVerdict:
    reasons = fixed_checks(case, result)
    corpus = _diagnosis_corpus(result)
    elements = match_elements_offline(case, corpus)

    if judge_client and judge_client.is_configured and case.elements:
        judged = await judge_elements_llm(case, corpus, judge_client, judge_model)
        if judged is not None:
            elements = judged
        else:
            reasons.append("note: judge LLM failed or returned unreadable JSON; fell back to pattern scoring")

    for elem in elements:
        if not elem.present:
            reasons.append(f"missing element: {elem.text}")

    diagnosis = result.get("diagnosis") or {}
    plan = result.get("plan") or {}
    safety = result.get("safety") or {}
    escalation = result.get("escalation") or {}
    token_usage = diagnosis.get("tokenUsage") or {}
    timing = result.get("recoveryTiming") or {}
    action = str(plan.get("action") or "none")

    false_positive = case.is_benign_negative and action != "none"
    expects_remediation = bool(case.expected_actions) and "none" not in case.expected_actions
    false_negative = expects_remediation and action == "none"

    return CaseVerdict(
        case_id=case.id,
        title=case.title,
        tags=list(case.tags),
        mode=str(diagnosis.get("mode") or "deterministic"),
        passed=all(r.startswith("note:") for r in reasons),
        action=action,
        expected_actions=list(case.expected_actions),
        safety_allowed=bool(safety.get("allowed")),
        escalation_required=bool(escalation.get("required")),
        inconclusive=bool(diagnosis.get("inconclusive")),
        is_benign_negative=case.is_benign_negative,
        false_positive=false_positive,
        false_negative=false_negative,
        confidence=float(result.get("confidence") or 0.0),
        overrode_prior=bool(diagnosis.get("overrodePrior")),
        iterations=int(diagnosis.get("iterations") or 1),
        latency_ms=int(diagnosis.get("latencyMs") or 0),
        recovery_latency_ms=int(timing.get("durationMs") or 0),
        workflow_ms=int(timing.get("totalWorkflowMs") or 0),
        total_tokens=int(token_usage.get("totalTokens") or 0),
        estimated_cost_usd=float(token_usage.get("estimatedCostUsd") or 0.0),
        root_cause=str(result.get("rootCause") or ""),
        reasons=reasons,
        elements=elements,
    )
