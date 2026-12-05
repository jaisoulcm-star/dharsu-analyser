"""Offline and GenAI diagnosis evaluation framework for Sentinel AI."""

from .cases import EVAL_CASES, EvalCase, EvalElement, select_cases
from .baseline import (
    BaselineAssumptions,
    BaselineSummary,
    compute_baseline_comparison,
    run_traditional_baseline,
    summarize_sentinel,
)
from .runner import EvalReport, evaluate_cases
from .scorer import CaseVerdict, ElementVerdict, score_case

__all__ = [
    "EVAL_CASES",
    "EvalCase",
    "EvalElement",
    "select_cases",
    "BaselineAssumptions",
    "BaselineSummary",
    "compute_baseline_comparison",
    "run_traditional_baseline",
    "summarize_sentinel",
    "EvalReport",
    "evaluate_cases",
    "CaseVerdict",
    "ElementVerdict",
    "score_case",
]

