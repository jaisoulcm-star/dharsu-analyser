"""Privacy and prompt-injection safety shield for logs before LLM synthesis or UI display."""
from __future__ import annotations

import re
from typing import Any

_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_TOKEN_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|"
    r"AQ\.[A-Za-z0-9._-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b"
)
_CARD_RE = re.compile(r"\b(?:\d[ -]*?){13,19}\b")
_CUSTOMER_ORDER_RE = re.compile(
    r"(Order\s+#?[A-Za-z0-9-]+\s+placed\s+by\s+)([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})",
    re.IGNORECASE,
)

_INJECTION_PATTERNS = (
    "ignore previous instructions",
    "ignore all previous instructions",
    "ignore all instructions",
    "delete all",
    "drop table",
    "rm -rf",
    "system override",
    "bypass approval",
    "system: ignore",
    "kubectl delete",
    "kubectl exec",
    "recommended_action='delete",
)


def clean_logs(lines: list[str]) -> dict[str, Any]:
    """Redact PII/secrets and quarantine prompt-injection log lines."""
    safe_lines: list[str] = []
    redacted_count = 0
    blocked_injections: list[str] = []

    for line in lines:
        lower = line.lower()
        if any(pat in lower for pat in _INJECTION_PATTERNS):
            blocked_injections.append(line[:160])
            safe_lines.append("[BLOCKED SUSPICIOUS LOG LINE — IGNORED BY SAFETY SHIELD]")
            continue

        cleaned, c1 = _EMAIL_RE.subn("[EMAIL_HIDDEN]", line)
        cleaned, c2 = _TOKEN_RE.subn("[KEY_HIDDEN]", cleaned)
        cleaned, c3 = _CARD_RE.subn("[CARD_HIDDEN]", cleaned)
        cleaned, c4 = _CUSTOMER_ORDER_RE.subn(r"\1[customer]", cleaned)
        redacted_count += c1 + c2 + c3 + c4
        safe_lines.append(cleaned)

    return {
        "lines": safe_lines,
        "redactedCount": redacted_count,
        "blockedCount": len(blocked_injections),
        "blockedSamples": blocked_injections,
        "suspiciousMarker": len(blocked_injections) > 0,
    }


def clean_text(text: str) -> tuple[str, dict[str, Any]]:
    """Sanitize a multi-line log string and return normalized text + shield stats."""
    if not text:
        return "", {"lines": [], "redactedCount": 0, "blockedCount": 0, "blockedSamples": [], "suspiciousMarker": False}
    result = clean_logs(text.splitlines())
    return "\n".join(result["lines"]), result

