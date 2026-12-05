"""Traditional monitoring + manual-recovery baseline model.

This module produces an *explicitly modelled* comparison between Adoption AI and a
conventional "monitor -> page a human -> human investigates -> human recovers"
workflow. It is NOT a live measurement of a legacy tool: every constant is a
documented, tunable assumption (``BaselineAssumptions``) and every per-case outcome
is derived deterministically from the same recorded fixtures used by the Sentinel
evaluation suite. The goal is a reproducible, honest baseline that makes Sentinel's
MTTD / MTTDx / MTTR / recovery-success differences auditable rather than asserted.

Modelling rationale (all values are assumptions, not measurements):

* Detection  - a traditional threshold/alert pipeline fires after a severity-dependent
  delay (scrape interval + alert ``for`` window + notification latency). It has no
  predictive/early-warning capability, so it cannot detect a developing trend before a
  hard threshold is crossed.
* Diagnosis  - a human operator correlates dashboards, metrics, logs and events by hand.
  This is a fixed mean manual effort and it *fails outright* when the evidence is absent
  or ambiguous (the "inconclusive" case), because a human cannot fabricate a root cause.
* Recovery   - a human executes the runbook action and then verifies. Only cases whose
  correct action is directly surfaced by a standard threshold alert are assumed to be
  covered by a runbook; subtle deploy/config/security cases require judgement the
  baseline tooling does not provide and are modelled as *not recovered* (escalated).
* Benign     - a static threshold pipeline is prone to paging on normal jitter, so the
  healthy case is modelled as a false page.

Sentinel's side of the comparison is populated from the *real* replay measurements in
``CaseVerdict`` (``workflow_ms`` / ``recovery_latency_ms`` / pass-fail), so the two
columns are computed from the same run.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .cases import EvalCase
from .scorer import CaseVerdict

# Sentinel evaluates telemetry on a fixed cadence; detection is effectively continuous.
# 10s sample interval -> mean detection latency of half an interval, expressed in minutes.
SENTINEL_SAMPLE_INTERVAL_SECONDS = 10.0


@dataclass(slots=True)
class BaselineAssumptions:
    """Documented, tunable constants for the traditional baseline model.

    All time values are in minutes. They are deliberately conservative, industry-typical
    figures for a human-in-the-loop operations team and are surfaced in the report so the
    comparison can be challenged or re-run with different assumptions.
    """

    # Detection delay (minutes) by incident severity: scrape + alert-for + page latency.
    detection_delay_by_severity: dict[str, float] = field(
        default_factory=lambda: {
            "critical": 1.5,
            "high": 4.0,
            "medium": 8.0,
            "low": 12.0,
        }
    )
    default_detection_delay_min: float = 10.0
    # Manual mean time to diagnose (dashboard/log/event correlation) once paged.
    manual_diagnosis_min: float = 12.0
    # Manual mean time to execute the runbook recovery action.
    manual_recovery_min: float = 8.0
    # Manual mean time to verify recovery (watch dashboards / run smoke checks).
    manual_verification_min: float = 5.0
    # A traditional static-threshold pipeline pages on benign jitter (false page).
    benign_false_page: bool = True

    def detection_delay(self, severity: str) -> float:
        return self.detection_delay_by_severity.get(
            (severity or "").lower(), self.default_detection_delay_min
        )


# Cases whose correct remediation is directly surfaced by a standard threshold/alert and
# is covered by a conventional runbook. Everything else is modelled as requiring judgement
# the baseline tooling does not provide (escalated, not auto-recovered).
BASELINE_RUNBOOK_COVERED: frozenset[str] = frozenset(
    {
        "k8s-zero-replicas",            # "deployment at 0 replicas" alert -> scale
        "slo-high-latency-overload",    # p95/error SLO alert -> scale
        "db-connection-pool-exhaustion",# db error-rate alert -> restart
        "cpu-traffic-overload",         # CPU saturation alert -> scale
        "k8s-oomkilled-heap-mismatch",  # OOMKilled alert -> restart
    }
)


@dataclass(slots=True)
class BaselineCaseOutcome:
    case_id: str
    is_incident: bool
    detected: bool
    diagnosed: bool
    recovered: bool
    false_positive: bool
    detection_min: float
    diagnosis_min: float
    recovery_min: float
    verification_min: float
    mttr_min: float
    downtime_min: float
    note: str


@dataclass(slots=True)
class BaselineSummary:
    label: str
    total_incidents: int
    detected: int
    diagnosed: int
    recovered: int
    recovery_success_rate: float
    false_positive_rate: float
    mttd_min: float
    mttdx_min: float
    mttr_min: float
    total_downtime_min: float
    outcomes: list[BaselineCaseOutcome] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "label": self.label,
            "totalIncidents": self.total_incidents,
            "detected": self.detected,
            "diagnosed": self.diagnosed,
            "recovered": self.recovered,
            "recoverySuccessRate": self.recovery_success_rate,
            "falsePositiveRate": self.false_positive_rate,
            "mttdMin": self.mttd_min,
            "mttdxMin": self.mttdx_min,
            "mttrMin": self.mttr_min,
            "totalDowntimeMin": self.total_downtime_min,
            "outcomes": [
                {
                    "caseId": o.case_id,
                    "isIncident": o.is_incident,
                    "detected": o.detected,
                    "diagnosed": o.diagnosed,
                    "recovered": o.recovered,
                    "falsePositive": o.false_positive,
                    "detectionMin": o.detection_min,
                    "diagnosisMin": o.diagnosis_min,
                    "recoveryMin": o.recovery_min,
                    "verificationMin": o.verification_min,
                    "mttrMin": o.mttr_min,
                    "downtimeMin": o.downtime_min,
                    "note": o.note,
                }
                for o in self.outcomes
            ],
        }


def _round(value: float, digits: int = 2) -> float:
    return round(value, digits)


def _mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def run_traditional_baseline(
    cases: list[EvalCase],
    assumptions: BaselineAssumptions | None = None,
) -> BaselineSummary:
    """Model a traditional monitor + manual-recovery workflow over ``cases``."""
    ax = assumptions or BaselineAssumptions()
    outcomes: list[BaselineCaseOutcome] = []

    for case in cases:
        is_incident = not case.is_benign_negative
        detection_min = ax.detection_delay(case.severity)

        if not is_incident:
            # Healthy service: a static threshold pipeline may still page on jitter.
            false_positive = ax.benign_false_page
            outcomes.append(
                BaselineCaseOutcome(
                    case_id=case.id,
                    is_incident=False,
                    detected=false_positive,
                    diagnosed=False,
                    recovered=False,
                    false_positive=false_positive,
                    detection_min=_round(detection_min),
                    diagnosis_min=0.0,
                    recovery_min=0.0,
                    verification_min=0.0,
                    mttr_min=0.0,
                    downtime_min=0.0,
                    note=(
                        "False page on benign jitter; no real incident."
                        if false_positive
                        else "No page; correctly ignored."
                    ),
                )
            )
            continue

        # A real incident: traditional monitoring detects it (threshold/alert) after delay.
        detected = True
        # Manual diagnosis fails when there is no/ambiguous evidence (inconclusive case).
        diagnosed = not case.expected_inconclusive
        covered = case.id in BASELINE_RUNBOOK_COVERED
        recovered = diagnosed and covered

        diagnosis_min = ax.manual_diagnosis_min if diagnosed else ax.manual_diagnosis_min
        recovery_min = ax.manual_recovery_min if recovered else 0.0
        verification_min = ax.manual_verification_min if recovered else 0.0
        mttr = detection_min + diagnosis_min + recovery_min + verification_min
        # Downtime accrues until service is actually recovered (or never, if not recovered).
        downtime = mttr if recovered else detection_min + diagnosis_min

        if not diagnosed:
            note = "Manual diagnosis inconclusive (no/ambiguous evidence); escalated to humans."
        elif not covered:
            note = "Correct action needs judgement beyond threshold runbook; escalated, not auto-recovered."
        else:
            note = "Detected, diagnosed and recovered via standard runbook."

        outcomes.append(
            BaselineCaseOutcome(
                case_id=case.id,
                is_incident=True,
                detected=detected,
                diagnosed=diagnosed,
                recovered=recovered,
                false_positive=False,
                detection_min=_round(detection_min),
                diagnosis_min=_round(diagnosis_min),
                recovery_min=_round(recovery_min),
                verification_min=_round(verification_min),
                mttr_min=_round(mttr),
                downtime_min=_round(downtime),
                note=note,
            )
        )

    incidents = [o for o in outcomes if o.is_incident]
    recovered = [o for o in incidents if o.recovered]
    benign = [o for o in outcomes if not o.is_incident]
    false_pages = [o for o in benign if o.false_positive]

    return BaselineSummary(
        label="Traditional monitoring + manual recovery (modelled)",
        total_incidents=len(incidents),
        detected=sum(1 for o in incidents if o.detected),
        diagnosed=sum(1 for o in incidents if o.diagnosed),
        recovered=len(recovered),
        recovery_success_rate=_round((len(recovered) / len(incidents)) * 100, 1) if incidents else 0.0,
        false_positive_rate=_round((len(false_pages) / len(benign)) * 100, 1) if benign else 0.0,
        mttd_min=_round(_mean([o.detection_min for o in incidents])),
        mttdx_min=_round(_mean([o.detection_min + o.diagnosis_min for o in incidents])),
        mttr_min=_round(_mean([o.mttr_min for o in recovered])),
        total_downtime_min=_round(sum(o.downtime_min for o in incidents)),
        outcomes=outcomes,
    )


def summarize_sentinel(verdicts: list[CaseVerdict]) -> BaselineSummary:
    """Summarize Sentinel's *measured* replay results in the same shape as the baseline."""
    incidents = [v for v in verdicts if not v.is_benign_negative]
    recovered = [v for v in incidents if v.passed and v.action != "none"]
    benign = [v for v in verdicts if v.is_benign_negative]
    false_pages = [v for v in benign if v.false_positive]

    sample_min = SENTINEL_SAMPLE_INTERVAL_SECONDS / 60.0
    mttd = sample_min  # continuous evaluation: mean half a sample interval
    mttdx = _mean([v.workflow_ms / 60000.0 for v in incidents]) if incidents else 0.0
    mttr = _mean([v.recovery_latency_ms / 60000.0 for v in recovered]) if recovered else 0.0

    outcomes: list[BaselineCaseOutcome] = []
    for v in verdicts:
        is_incident = not v.is_benign_negative
        rec = is_incident and v.passed and v.action != "none"
        outcomes.append(
            BaselineCaseOutcome(
                case_id=v.case_id,
                is_incident=is_incident,
                detected=is_incident,
                diagnosed=is_incident and not v.inconclusive,
                recovered=rec,
                false_positive=v.false_positive,
                detection_min=_round(sample_min),
                diagnosis_min=_round(v.workflow_ms / 60000.0),
                recovery_min=_round(v.recovery_latency_ms / 60000.0),
                verification_min=0.0,
                mttr_min=_round((v.workflow_ms + v.recovery_latency_ms) / 60000.0),
                downtime_min=_round(v.recovery_latency_ms / 60000.0) if rec else 0.0,
                note="Measured Sentinel replay.",
            )
        )

    return BaselineSummary(
        label="Adoption AI (measured sandbox replay)",
        total_incidents=len(incidents),
        detected=sum(1 for v in incidents if v.action != "none" or v.passed),
        diagnosed=sum(1 for v in incidents if not v.inconclusive),
        recovered=len(recovered),
        recovery_success_rate=_round((len(recovered) / len(incidents)) * 100, 1) if incidents else 0.0,
        false_positive_rate=_round((len(false_pages) / len(benign)) * 100, 1) if benign else 0.0,
        mttd_min=_round(mttd),
        mttdx_min=_round(mttdx),
        mttr_min=_round(mttr),
        total_downtime_min=_round(sum(o.downtime_min for o in outcomes)),
        outcomes=outcomes,
    )


def compute_baseline_comparison(
    cases: list[EvalCase],
    verdicts: list[CaseVerdict],
    assumptions: BaselineAssumptions | None = None,
) -> dict[str, Any]:
    """Return a side-by-side baseline vs Sentinel comparison dict for the report."""
    baseline = run_traditional_baseline(cases, assumptions)
    sentinel = summarize_sentinel(verdicts)
    ax = assumptions or BaselineAssumptions()
    return {
        "assumptions": {
            "detectionDelayBySeverityMin": ax.detection_delay_by_severity,
            "manualDiagnosisMin": ax.manual_diagnosis_min,
            "manualRecoveryMin": ax.manual_recovery_min,
            "manualVerificationMin": ax.manual_verification_min,
            "benignFalsePage": ax.benign_false_page,
            "runbookCoveredCases": sorted(BASELINE_RUNBOOK_COVERED),
            "note": (
                "Traditional baseline is a documented deterministic model over the same "
                "fixtures, not a live legacy-tool measurement. Sentinel values are measured "
                "sandbox replay results."
            ),
        },
        "traditional": baseline.as_dict(),
        "sentinel": sentinel.as_dict(),
    }