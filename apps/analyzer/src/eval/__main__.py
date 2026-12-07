"""CLI entrypoint for Adoption AI diagnosis evaluation.

Usage:
  uv run python -m src.eval --list
  uv run python -m src.eval --mode deterministic --strict
  uv run python -m src.eval --mode compare --cases tag:kubernetes --judge
"""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import sys

from dotenv import load_dotenv

from .cases import EVAL_CASES
from .runner import evaluate_cases


def main(argv: list[str] | None = None) -> int:
    load_dotenv(Path(__file__).resolve().parents[2] / ".env")
    parser = argparse.ArgumentParser(description="Run Adoption AI diagnosis evaluation suite")
    parser.add_argument("--list", action="store_true", help="List available evaluation cases")
    parser.add_argument("--mode", choices=["deterministic", "genai", "compare"], default="deterministic")
    parser.add_argument("--cases", default=None, help="Comma-separated case IDs or tag:<name>")
    parser.add_argument("--judge", action="store_true", help="Enable LLM-as-Judge semantic element grading")
    parser.add_argument("--judge-model", default=None, help="Override judge LLM model name")
    parser.add_argument("--out", default="eval-results", help="Output directory for Markdown and JSON reports")
    parser.add_argument("--strict", action="store_true", help="Exit with code 1 if any case fails")
    args = parser.parse_args(argv)

    if args.list:
        for case in EVAL_CASES:
            print(f"{case.id:<32} {','.join(case.tags):<34} {case.title}")
        return 0

    report = asyncio.run(
        evaluate_cases(
            mode=args.mode,
            selector=args.cases,
            use_judge=args.judge,
            judge_model=args.judge_model,
        )
    )
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    md_path = out_dir / f"{report.run_id}.md"
    json_path = out_dir / f"{report.run_id}.json"
    md_path.write_text(report.markdown, encoding="utf-8")
    json_path.write_text(json.dumps(report.as_dict(), indent=2), encoding="utf-8")

    print(report.markdown)
    print(f"\nSaved reports to {md_path} and {json_path}")

    if args.strict and report.passed_cases < report.total_cases:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

