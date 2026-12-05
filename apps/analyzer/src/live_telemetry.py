"""Read live rolling telemetry, logs, deploys, and historical context from Sentinel's API."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

import httpx


@dataclass(slots=True)
class ServiceTelemetry:
    service: str
    health: str
    latency_ms: int
    error_rate: float
    request_count: int
    cpu_percent: float = 0.0
    memory_percent: float = 0.0
    db_error_rate: float = 0.0
    rps: float = 0.0
    series: dict[str, list[float]] = field(default_factory=dict)
    logs: list[str] = field(default_factory=list)
    recent_deploys: list[dict[str, Any]] = field(default_factory=list)
    historical_incidents: list[dict[str, Any]] = field(default_factory=list)
    simulation_active: bool = False


class SentinelTelemetryClient:
    def __init__(self) -> None:
        self.enabled = os.getenv("SENTINEL_TELEMETRY_ENABLED", "true").lower() == "true"
        self.api_url = os.getenv("SENTINEL_API_URL", "http://localhost:4000").rstrip("/")

    async def get_service(self, service: str) -> ServiceTelemetry | None:
        if not self.enabled:
            return None
        headers: dict[str, str] = {}
        api_key = os.getenv("SENTINEL_API_KEY", "").strip()
        if api_key:
            headers["x-api-key"] = api_key
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                response = await client.get(f"{self.api_url}/api/telemetry/services/{service}", headers=headers)
            if response.status_code == 404:
                return None
            response.raise_for_status()
            payload = response.json()
            return ServiceTelemetry(
                service=str(payload["name"]),
                health=str(payload["health"]),
                latency_ms=int(payload["latency"]),
                error_rate=float(payload["errorRate"]),
                request_count=int(payload["requestCount"]),
                cpu_percent=float(payload.get("cpuPercent") or 0.0),
                memory_percent=float(payload.get("memoryPercent") or 0.0),
                db_error_rate=float(payload.get("dbErrorRate") or 0.0),
                rps=float(payload.get("rps") or 0.0),
                series=dict(payload.get("series") or {}),
                logs=[str(x) for x in (payload.get("logs") or [])],
                recent_deploys=[x for x in (payload.get("recentDeploys") or []) if isinstance(x, dict)],
                historical_incidents=[x for x in (payload.get("historicalIncidents") or []) if isinstance(x, dict)],
                simulation_active=bool(payload.get("simulationActive", False)),
            )
        except (httpx.HTTPError, KeyError, TypeError, ValueError):
            return None

    async def heal_simulation(self, service: str, action: str, incident_id: str) -> bool:
        """Apply bounded sandbox recovery to an active test-environment simulation."""
        if not self.enabled:
            return False
        headers: dict[str, str] = {"x-sentinel-role": "operator"}
        api_key = os.getenv("SENTINEL_API_KEY", "").strip()
        if api_key:
            headers["x-api-key"] = api_key
        try:
            async with httpx.AsyncClient(timeout=3.0) as client:
                response = await client.post(
                    f"{self.api_url}/api/simulations/heal",
                    headers=headers,
                    json={"service": service, "action": action, "incidentId": incident_id},
                )
            return response.status_code < 400
        except httpx.HTTPError:
            return False
