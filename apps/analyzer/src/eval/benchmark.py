"""Live API & analyzer performance benchmark measuring real latency, throughput, concurrency, CPU, and memory."""

from __future__ import annotations

import asyncio
import math
import os
import resource
import sys
import time
from typing import Any

import httpx


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, math.ceil(len(sorted_vals) * pct) - 1))
    return round(sorted_vals[idx], 2)


def measure_process_resources() -> tuple[float, float]:
    """Return (cpu_seconds_used, resident_memory_mb) from OS resource stats."""
    usage = resource.getrusage(resource.RUSAGE_SELF)
    cpu_seconds = usage.ru_utime + usage.ru_stime
    # macOS returns ru_maxrss in bytes, Linux returns kilobytes
    divisor = (1024 * 1024) if sys.platform == "darwin" else 1024
    mem_mb = round(usage.ru_maxrss / divisor, 2)
    return cpu_seconds, mem_mb


async def run_api_benchmark(
    app: Any,
    *,
    total_requests: int = 100,
    concurrency: int = 20,
    endpoint: str = "/health",
) -> dict[str, Any]:
    """Execute concurrent requests against the ASGI app and measure real performance."""
    total_requests = max(10, min(total_requests, 500))
    concurrency = max(1, min(concurrency, 50))
    latencies_ms: list[float] = []
    successes = 0
    failures = 0

    cpu_before, _ = measure_process_resources()
    wall_start = time.perf_counter()
    semaphore = asyncio.Semaphore(concurrency)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://sentinel-benchmark") as client:
        async def _one() -> None:
            nonlocal successes, failures
            async with semaphore:
                t0 = time.perf_counter()
                try:
                    res = await client.get(endpoint)
                    dt = (time.perf_counter() - t0) * 1000.0
                    latencies_ms.append(dt)
                    if res.status_code < 400:
                        successes += 1
                    else:
                        failures += 1
                except Exception:
                    latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                    failures += 1

        await asyncio.gather(*(_one() for _ in range(total_requests)))

    wall_elapsed = max(0.001, time.perf_counter() - wall_start)
    cpu_after, mem_mb = measure_process_resources()
    cpu_delta = max(0.0, cpu_after - cpu_before)
    cpu_cores = max(1, os.cpu_count() or 1)
    cpu_percent = round(min(100.0, (cpu_delta / (wall_elapsed * cpu_cores)) * 100.0), 2)

    sorted_lat = sorted(latencies_ms)
    return {
        "endpoint": endpoint,
        "totalRequests": total_requests,
        "concurrency": concurrency,
        "successfulRequests": successes,
        "failedRequests": failures,
        "concurrentSuccessRate": round((successes / total_requests) * 100.0, 2),
        "durationSeconds": round(wall_elapsed, 3),
        "throughputRps": round(total_requests / wall_elapsed, 2),
        "apiLatencyMs": {
            "min": round(sorted_lat[0], 2) if sorted_lat else 0.0,
            "p50": _percentile(sorted_lat, 0.50),
            "p95": _percentile(sorted_lat, 0.95),
            "p99": _percentile(sorted_lat, 0.99),
            "max": round(sorted_lat[-1], 2) if sorted_lat else 0.0,
        },
        "processResources": {
            "cpuPercent": cpu_percent,
            "memoryMb": mem_mb,
        },
    }

