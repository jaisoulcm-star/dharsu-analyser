"""Human escalation for remediation failures.

Notification delivery is best-effort: a failed Slack or SMTP request must never
hide the original failed remediation from the incident report.
"""

from __future__ import annotations

import asyncio
import os
import smtplib
from dataclasses import dataclass
from email.message import EmailMessage

import httpx


@dataclass(slots=True)
class Escalation:
    required: bool
    delivered: bool
    channels: list[str]
    details: list[str]

    def as_dict(self) -> dict[str, object]:
        return {
            "required": self.required,
            "delivered": self.delivered,
            "channels": self.channels,
            "details": self.details,
        }


class Notifier:
    async def escalate(self, incident_id: str, service: str, namespace: str, reason: str, report: str) -> Escalation:
        message = (
            f":rotating_light: Sentinel requires human intervention\n"
            f"Incident: {incident_id}\nService: {service}\nNamespace: {namespace}\n"
            f"Reason: {reason}\nReport: {report}"
        )
        channels: list[str] = []
        details: list[str] = []

        slack_url = os.getenv("SLACK_WEBHOOK_URL", "").strip()
        if slack_url:
            try:
                async with httpx.AsyncClient(timeout=8) as client:
                    response = await client.post(slack_url, json={"text": message})
                    response.raise_for_status()
                channels.append("slack")
                details.append("Slack escalation delivered.")
            except httpx.HTTPError as exc:
                details.append(f"Slack escalation failed: {exc.__class__.__name__}.")

        email_to = os.getenv("ALERT_EMAIL_TO", "").strip()
        smtp_host = os.getenv("SMTP_HOST", "").strip()
        if email_to and smtp_host:
            try:
                await asyncio.to_thread(self._send_email, email_to, smtp_host, message)
                channels.append("email")
                details.append("Email escalation delivered.")
            except (OSError, smtplib.SMTPException) as exc:
                details.append(f"Email escalation failed: {exc.__class__.__name__}.")

        if not channels and not details:
            details.append("No Slack webhook or SMTP recipient is configured.")
        return Escalation(required=True, delivered=bool(channels), channels=channels, details=details)

    @staticmethod
    def _send_email(email_to: str, smtp_host: str, message: str) -> None:
        port = int(os.getenv("SMTP_PORT", "587"))
        username = os.getenv("SMTP_USERNAME", "")
        password = os.getenv("SMTP_PASSWORD", "")
        sender = os.getenv("ALERT_EMAIL_FROM", username or "sentinel@localhost")
        email = EmailMessage()
        email["Subject"] = "[Sentinel] Human intervention required"
        email["From"] = sender
        email["To"] = email_to
        email.set_content(message)
        with smtplib.SMTP(smtp_host, port, timeout=10) as client:
            client.starttls()
            if username:
                client.login(username, password)
            client.send_message(email)
