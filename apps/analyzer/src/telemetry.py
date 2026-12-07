"""OpenTelemetry and Prometheus metrics setup for the FastAPI agent runtime."""

from __future__ import annotations

import os
import resource
import sys
import threading
import time
from collections import defaultdict

from opentelemetry import metrics, trace
_LOCK = threading.Lock()
_STARTED_AT = time.monotonic()
_HTTP_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 15.0, 30.0)
_http_requests: dict[tuple[str, str, str], int] = defaultdict(int)
_http_errors: dict[str, int] = defaultdict(int)
_http_duration_buckets: dict[str, list[int]] = {}
_http_duration_sum: dict[str, float] = defaultdict(float)
_http_duration_count: dict[str, int] = defaultdict(int)
_agent_stages: dict[tuple[str, str], int] = defaultdict(int)
_safety_rejections: int = 0


def _esc(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def _resident_memory_bytes() -> int:
    try:
        with open("/proc/self/statm", encoding="utf-8") as fh:
            parts = fh.read().split()
            if len(parts) >= 2:
                return int(parts[1]) * os.sysconf("SC_PAGE_SIZE")
    except OSError:
        pass
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return rss if sys.platform == "darwin" else rss * 1024


def record_http_metric(route: str, method: str, status: int, duration_seconds: float) -> None:
    safe_route = route or "unmatched"
    sec = max(0.0, float(duration_seconds))
    with _LOCK:
        _http_requests[(safe_route, method, str(status))] += 1
        if status >= 500:
            _http_errors[safe_route] += 1
        buckets = _http_duration_buckets.setdefault(safe_route, [0] * len(_HTTP_BUCKETS))
        for idx, bound in enumerate(_HTTP_BUCKETS):
            if sec <= bound:
                buckets[idx] += 1
        _http_duration_sum[safe_route] += sec
        _http_duration_count[safe_route] += 1


def record_agent_stage(stage: str, status: str = "completed") -> None:
    with _LOCK:
        _agent_stages[(stage, status)] += 1


def record_safety_rejection() -> None:
    global _safety_rejections
    with _LOCK:
        _safety_rejections += 1


def active_trace_fields() -> dict[str, str]:
    span = trace.get_current_span()
    if span is None:
        return {}
    ctx = span.get_span_context()
    if not ctx or not ctx.is_valid:
        return {}
    return {
        "traceId": f"{ctx.trace_id:032x}",
        "spanId": f"{ctx.span_id:016x}",
    }


def render_prometheus_metrics() -> str:
    cpu = time.process_time()
    uptime = max(0.0, time.monotonic() - _STARTED_AT)
    lines = [
        "# HELP sentinel_analyzer_up Whether the Adoption AI Analyzer service is healthy.",
        "# TYPE sentinel_analyzer_up gauge",
        "sentinel_analyzer_up 1",
        "# HELP sentinel_analyzer_process_resident_memory_bytes Resident memory size in bytes.",
        "# TYPE sentinel_analyzer_process_resident_memory_bytes gauge",
        f"sentinel_analyzer_process_resident_memory_bytes {_resident_memory_bytes()}",
        "# HELP sentinel_analyzer_process_cpu_seconds_total Total CPU time consumed in seconds.",
        "# TYPE sentinel_analyzer_process_cpu_seconds_total counter",
        f"sentinel_analyzer_process_cpu_seconds_total {cpu:.6f}",
        "# HELP sentinel_analyzer_process_uptime_seconds Process uptime in seconds.",
        "# TYPE sentinel_analyzer_process_uptime_seconds gauge",
        f"sentinel_analyzer_process_uptime_seconds {uptime:.3f}",
        "# HELP sentinel_safety_rejected_total Total remediation plans rejected by safety policy.",
        "# TYPE sentinel_safety_rejected_total counter",
        f"sentinel_safety_rejected_total {_safety_rejections}",
    ]
    with _LOCK:
        lines.extend([
            "# HELP sentinel_analyzer_http_requests_total Total HTTP requests served by Analyzer.",
            "# TYPE sentinel_analyzer_http_requests_total counter",
        ])
        for (route, method, status), count in sorted(_http_requests.items()):
            lines.append(
                f'sentinel_analyzer_http_requests_total{{route="{_esc(route)}",method="{_esc(method)}",status="{_esc(status)}"}} {count}'
            )
        lines.extend([
            "# HELP sentinel_analyzer_http_errors_total Total 5xx HTTP errors served by Analyzer.",
            "# TYPE sentinel_analyzer_http_errors_total counter",
        ])
        for route, count in sorted(_http_errors.items()):
            lines.append(f'sentinel_analyzer_http_errors_total{{route="{_esc(route)}"}} {count}')
        lines.extend([
            "# HELP sentinel_analyzer_http_request_duration_seconds Analyzer HTTP latency histogram in seconds.",
            "# TYPE sentinel_analyzer_http_request_duration_seconds histogram",
        ])
        for route, buckets in sorted(_http_duration_buckets.items()):
            for idx, bound in enumerate(_HTTP_BUCKETS):
                lines.append(
                    f'sentinel_analyzer_http_request_duration_seconds_bucket{{route="{_esc(route)}",le="{bound}"}} {buckets[idx]}'
                )
            lines.append(
                f'sentinel_analyzer_http_request_duration_seconds_bucket{{route="{_esc(route)}",le="+Inf"}} {_http_duration_count[route]}'
            )
            lines.append(
                f'sentinel_analyzer_http_request_duration_seconds_sum{{route="{_esc(route)}"}} {_http_duration_sum[route]:.6f}'
            )
            lines.append(
                f'sentinel_analyzer_http_request_duration_seconds_count{{route="{_esc(route)}"}} {_http_duration_count[route]}'
            )
        lines.extend([
            "# HELP sentinel_agent_stage_completed_total Total completed agent pipeline stages.",
            "# TYPE sentinel_agent_stage_completed_total counter",
        ])
        for (stage, status), count in sorted(_agent_stages.items()):
            lines.append(
                f'sentinel_agent_stage_completed_total{{stage="{_esc(stage)}",status="{_esc(status)}"}} {count}'
            )
    return "\n".join(lines) + "\n"


def configure_telemetry(app: object) -> None:
    """Export telemetry when an explicitly reachable OTLP endpoint is configured.

    Telemetry export is intentionally optional: a collector outage must not
    prevent the analysis service from investigating or healing a workload.
    """
    trace_endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
    metric_endpoint = os.getenv("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "").strip() or (
        trace_endpoint.replace("/v1/traces", "/v1/metrics") if trace_endpoint else ""
    )
    if not trace_endpoint and not metric_endpoint:
        return

    # The API-only prediction path does not load the SDK, exporters, or
    # framework instrumentation unless a collector is explicitly configured.
    from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
    from opentelemetry.sdk.resources import SERVICE_NAME, SERVICE_VERSION, Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    resource = Resource.create(
        {
            SERVICE_NAME: os.getenv("OTEL_SERVICE_NAME", "sentinel-analyzer"),
            SERVICE_VERSION: "0.2.0",
            "k8s.namespace.name": os.getenv("POD_NAMESPACE", "sentinel-system"),
            "deployment.environment": os.getenv("ENVIRONMENT", "development"),
        }
    )
    provider = TracerProvider(resource=resource)
    if trace_endpoint:
        try:
            provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=trace_endpoint, timeout=2.0)))
        except Exception:
            pass
    trace.set_tracer_provider(provider)

    readers = []
    if metric_endpoint:
        try:
            readers = [
                PeriodicExportingMetricReader(
                    OTLPMetricExporter(endpoint=metric_endpoint, timeout=2.0),
                    export_interval_millis=15_000,
                )
            ]
        except Exception:
            readers = []
    metrics.set_meter_provider(MeterProvider(resource=resource, metric_readers=readers))
    FastAPIInstrumentor.instrument_app(app)  # type: ignore[arg-type]


tracer = trace.get_tracer("sentinel-analyzer", "0.2.0")
meter = metrics.get_meter("sentinel-analyzer", "0.2.0")
agent_stage_counter = meter.create_counter("sentinel.agent.stage.completed", description="Completed SRE agent stages")
safety_rejection_counter = meter.create_counter("sentinel.safety.rejected", description="Rejected remediation plans")
