"""Statistical anomaly detection, predictive failure forecasting, and service topology.

Clearly distinguishes:
- Threshold-based checks (SLO bounds)
- Statistical anomaly detection (Median Absolute Deviation modified Z-score)
- Predictive trend forecasting (linear velocity projection of saturation/SLO breach)
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# Default service dependency topology (upstream caller -> downstream dependencies)
DEFAULT_DEPENDENCY_GRAPH: dict[str, list[str]] = {
    "ride-gateway": ["driver-service", "pricing-service", "payment-service"],
    "driver-service": ["postgres-db", "redis-cache"],
    "pricing-service": ["redis-cache"],
    "payment-service": ["postgres-db"],
    "checkout-service": ["payment-service", "inventory-service", "postgres-db"],
    "inventory-service": ["postgres-db", "redis-cache"],
    "search-service": ["redis-cache"],
}


@dataclass(slots=True)
class AnomalySignal:
    metric: str
    detection_type: str  # "threshold" | "statistical-anomaly" | "predictive-ai"
    current_value: float
    baseline_median: float
    mad_z_score: float
    slope_per_sample: float
    predicted_breach_minutes: float | None
    severity: str
    detail: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "metric": self.metric,
            "detectionType": self.detection_type,
            "currentValue": self.current_value,
            "baselineMedian": self.baseline_median,
            "madZScore": self.mad_z_score,
            "slopePerSample": self.slope_per_sample,
            "predictedBreachMinutes": self.predicted_breach_minutes,
            "severity": self.severity,
            "detail": self.detail,
        }


def _median(values: list[float]) -> float:
    s = sorted(values)
    n = len(s)
    if n == 0:
        return 0.0
    mid = n // 2
    return s[mid] if n % 2 == 1 else (s[mid - 1] + s[mid]) / 2.0


def compute_mad_z_score(series: list[float], current: float) -> tuple[float, float]:
    """Compute lagged Median and modified MAD Z-score (0.6745 * |x - med| / MAD)."""
    if len(series) < 3:
        med = _median(series) if series else current
        return round(med, 3), 0.0
    med = _median(series)
    abs_devs = [abs(x - med) for x in series]
    mad = _median(abs_devs)
    scale = mad if mad > 1e-6 else max(1e-6, abs(med) * 0.05)
    z = 0.6745 * abs(current - med) / scale
    return round(med, 3), round(z, 2)


def linear_slope(series: list[float]) -> float:
    """Compute ordinary least-squares slope per sample over recent window."""
    n = len(series)
    if n < 3:
        return 0.0
    x_mean = (n - 1) / 2.0
    y_mean = sum(series) / n
    num = sum((i - x_mean) * (y - y_mean) for i, y in enumerate(series))
    den = sum((i - x_mean) ** 2 for i in range(n))
    return round(num / den, 4) if den > 1e-9 else 0.0


def analyze_telemetry_anomalies(
    *,
    series_by_metric: dict[str, list[float]],
    current_metrics: dict[str, float],
    sample_interval_seconds: float = 10.0,
) -> list[AnomalySignal]:
    """Run threshold, MAD statistical anomaly, and predictive linear-trend checks."""
    thresholds: dict[str, tuple[float, float, str]] = {
        "p95LatencyMs": (2500.0, 250.0, "ms"),
        "errorRate": (5.0, 2.0, "%"),
        "cpuPercent": (85.0, 35.0, "%"),
        "memoryPercent": (85.0, 45.0, "%"),
        "dbErrorRate": (2.0, 1.0, "%"),
    }
    signals: list[AnomalySignal] = []
    for metric, (limit, min_sig, unit) in thresholds.items():
        current = float(current_metrics.get(metric, 0.0))
        history = [float(v) for v in series_by_metric.get(metric, [])]
        lagged = history[:-1] if len(history) > 3 else history
        baseline_med, z_score = compute_mad_z_score(lagged, current)
        slope = linear_slope(history[-12:])

        if current >= limit:
            signals.append(
                AnomalySignal(
                    metric=metric,
                    detection_type="threshold",
                    current_value=round(current, 2),
                    baseline_median=baseline_med,
                    mad_z_score=z_score,
                    slope_per_sample=slope,
                    predicted_breach_minutes=0.0,
                    severity="critical" if current >= limit * 1.25 else "high",
                    detail=f"{metric}={current:.1f}{unit} breached threshold {limit:.1f}{unit} (MAD z={z_score:.2f})",
                )
            )
        elif z_score >= 3.5 and current > baseline_med * 1.35 and current >= min_sig:
            signals.append(
                AnomalySignal(
                    metric=metric,
                    detection_type="statistical-anomaly",
                    current_value=round(current, 2),
                    baseline_median=baseline_med,
                    mad_z_score=z_score,
                    slope_per_sample=slope,
                    predicted_breach_minutes=None,
                    severity="high" if z_score >= 6.0 else "medium",
                    detail=f"{metric}={current:.1f}{unit} spiked anomalously above median {baseline_med:.1f}{unit} (z={z_score:.2f})",
                )
            )
        elif slope > 0 and current > limit * 0.55:
            samples_to_breach = (limit - current) / slope
            mins_to_breach = round((samples_to_breach * sample_interval_seconds) / 60.0, 1)
            if 0 < mins_to_breach <= 15.0:
                signals.append(
                    AnomalySignal(
                        metric=metric,
                        detection_type="predictive-ai",
                        current_value=round(current, 2),
                        baseline_median=baseline_med,
                        mad_z_score=z_score,
                        slope_per_sample=slope,
                        predicted_breach_minutes=mins_to_breach,
                        severity="medium" if mins_to_breach <= 5.0 else "low",
                        detail=f"Predictive trend: {metric} rising at +{slope:.2f}{unit}/sample; projected breach in ~{mins_to_breach}m",
                    )
                )
    return signals


def resolve_blast_radius(
    service: str,
    dependency_graph: dict[str, list[str]] | None = None,
) -> dict[str, list[str]]:
    """Compute upstream callers and downstream dependencies for a service."""
    graph = dependency_graph or DEFAULT_DEPENDENCY_GRAPH
    downstream = list(graph.get(service, []))
    upstream = sorted(caller for caller, deps in graph.items() if service in deps)
    affected = sorted({service, *upstream})
    return {
        "service": [service],
        "upstreamCallers": upstream,
        "downstreamDependencies": downstream,
        "affectedServices": affected,
    }

