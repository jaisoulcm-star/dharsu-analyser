from __future__ import annotations

import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from unittest.mock import patch

from fastapi.testclient import TestClient

from src.main import app
from src.observability import ObservabilityClient


class _MockObsHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        if parsed.path == "/api/v1/query":
            self.wfile.write(
                json.dumps(
                    {
                        "status": "success",
                        "data": {
                            "resultType": "vector",
                            "result": [{"metric": {"service": "driver-service"}, "value": [1733400000, "24.5"]}],
                        },
                    }
                ).encode()
            )
            return
        if parsed.path == "/loki/api/v1/query_range":
            self.wfile.write(
                json.dumps(
                    {
                        "status": "success",
                        "data": {
                            "result": [
                                {
                                    "stream": {"namespace": "demo", "service": "driver-service"},
                                    "values": [
                                        [
                                            "1733400000000000000",
                                            json.dumps(
                                                {
                                                    "level": "error",
                                                    "service": "driver-service",
                                                    "traceId": "abcdef1234567890abcdef1234567890",
                                                    "message": "upstream 503 failure",
                                                }
                                            ),
                                        ]
                                    ],
                                }
                            ]
                        },
                    }
                ).encode()
            )
            return
        if parsed.path == "/api/search":
            self.wfile.write(
                json.dumps(
                    {
                        "traces": [
                            {
                                "traceID": "abcdef1234567890abcdef1234567890",
                                "rootServiceName": "ride-gateway",
                                "rootTraceName": "POST /rides",
                                "durationMs": 512,
                                "errorCount": 1,
                            }
                        ]
                    }
                ).encode()
            )
            return
        self.wfile.write(b"{}")

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return


class ObservabilityIntegrationTests(unittest.IsolatedAsyncioTestCase):
    def test_analyzer_metrics_and_traceparent_propagation(self) -> None:
        client = TestClient(app)
        trace_id = "0af7651916cd43dd8448eb211c80319c"
        parent_span = "b7ad6b7169203331"
        health = client.get("/health", headers={"traceparent": f"00-{trace_id}-{parent_span}-01"})
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.headers.get("x-trace-id"), trace_id)

        metrics = client.get("/metrics")
        self.assertEqual(metrics.status_code, 200)
        self.assertIn("text/plain", metrics.headers["content-type"])
        self.assertIn("sentinel_analyzer_up 1", metrics.text)
        self.assertIn('sentinel_analyzer_http_requests_total{route="/health",method="GET",status="200"}', metrics.text)

    async def test_unconfigured_observability_reports_unavailable_without_fake_data(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PROMETHEUS_URL", None)
            os.environ.pop("LOKI_URL", None)
            os.environ.pop("TEMPO_URL", None)
            obs = ObservabilityClient()
            evidence = await obs.gather_incident_evidence("driver-service", "demo")
        self.assertFalse(evidence.prometheus_available)
        self.assertFalse(evidence.loki_available)
        self.assertFalse(evidence.tempo_available)
        self.assertEqual(evidence.metrics, {})
        self.assertEqual(evidence.logs, [])
        self.assertEqual(evidence.trace_ids, [])

    async def test_live_prometheus_loki_tempo_evidence_collection(self) -> None:
        class _Server(ThreadingHTTPServer):
            request_queue_size = 64
            daemon_threads = True

        server = _Server(("127.0.0.1", 0), _MockObsHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            obs = ObservabilityClient(prometheus_url=base, loki_url=base, tempo_url=base)
            evidence = await obs.gather_incident_evidence("driver-service", "demo")
        finally:
            server.shutdown()
            server.server_close()

        self.assertTrue(evidence.prometheus_available, evidence.prometheus_detail)
        self.assertTrue(evidence.loki_available, evidence.loki_detail)
        self.assertTrue(evidence.tempo_available, evidence.tempo_detail)
        self.assertGreater(len(evidence.metrics), 0)
        self.assertEqual(len(evidence.logs), 1)
        self.assertIn("abcdef1234567890abcdef1234567890", evidence.trace_ids)
        self.assertEqual(len(evidence.error_traces), 1)


if __name__ == "__main__":
    unittest.main()
