"""Transport-level client and diagnostics for a Foundry-deployed SigNoz MCP server.

The server discovers its exact query tools at runtime, rather than hard-coding a
private SigNoz API. When enabled, read-only telemetry context can be fetched via
discovered MCP tools to enrich Generative AI root-cause diagnosis, while strict
timeouts ensure a slow or unavailable MCP server never blocks Kubernetes recovery.
"""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass, field
from typing import Any

import httpx

READONLY_TOOL_HINTS = ("log", "metric", "trace", "alert", "service", "span", "query", "get", "list")


@dataclass(slots=True)
class McpProbe:
    connected: bool
    tools: list[str]
    detail: str
    session_id: str | None = None
    tool_schemas: list[dict[str, Any]] = field(default_factory=list)


class SigNozMcpClient:
    def __init__(self, url: str | None = None, api_key: str | None = None) -> None:
        self.url = (url or os.getenv("SIGNOZ_MCP_URL", "http://localhost:8000/mcp")).strip()
        self.api_key = (api_key if api_key is not None else os.getenv("SIGNOZ_API_KEY", "")).strip()

    def _headers(self, session_id: str | None = None) -> dict[str, str]:
        headers = {"accept": "application/json, text/event-stream", "content-type": "application/json"}
        if self.api_key:
            headers["SIGNOZ-API-KEY"] = self.api_key
        if session_id:
            headers["mcp-session-id"] = session_id
        return headers

    async def probe(self) -> McpProbe:
        """Negotiate MCP and list available tools without making unsafe assumptions."""
        livez = self.url.removesuffix("/mcp").removesuffix("/sse") + "/livez"
        try:
            async with httpx.AsyncClient(timeout=3.5) as client:
                health = await client.get(livez, headers=self._headers())
                if health.status_code >= 400:
                    return McpProbe(False, [], f"MCP health endpoint returned {health.status_code}")
                initialize = await client.post(
                    self.url,
                    headers=self._headers(),
                    json={
                        "jsonrpc": "2.0",
                        "id": "sentinel-initialize",
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": {},
                            "clientInfo": {"name": "sentinel-ai", "version": "0.1.0"},
                        },
                    },
                )
                session_id = initialize.headers.get("mcp-session-id")
                listed = await client.post(
                    self.url,
                    headers=self._headers(session_id),
                    json={"jsonrpc": "2.0", "id": "sentinel-tools", "method": "tools/list", "params": {}},
                )
                payload: dict[str, Any] = listed.json()
                raw_tools = payload.get("result", {}).get("tools", [])
                tools = [str(tool.get("name")) for tool in raw_tools if tool.get("name")]
                return McpProbe(
                    True,
                    tools,
                    "MCP tool catalog discovered",
                    session_id=session_id,
                    tool_schemas=[t for t in raw_tools if isinstance(t, dict)],
                )
        except (httpx.HTTPError, ValueError) as exc:
            return McpProbe(False, [], f"MCP unavailable: {exc.__class__.__name__}")

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        session_id: str | None = None,
        timeout: float = 3.0,
    ) -> dict[str, Any] | None:
        """Invoke a single read-only MCP tool safely; returns None on failure."""
        if not any(hint in tool_name.lower() for hint in READONLY_TOOL_HINTS):
            return None
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(
                    self.url,
                    headers=self._headers(session_id),
                    json={
                        "jsonrpc": "2.0",
                        "id": f"sentinel-call-{tool_name}",
                        "method": "tools/call",
                        "params": {"name": tool_name, "arguments": arguments},
                    },
                )
                if resp.status_code >= 400:
                    return None
                data = resp.json()
                if "error" in data:
                    return None
                return data.get("result")
        except (httpx.HTTPError, ValueError):
            return None

    async def gather_telemetry_context(
        self,
        service: str,
        namespace: str,
        probe: McpProbe,
    ) -> list[dict[str, Any]]:
        """Best-effort parallel enrichment from discovered read-only SigNoz MCP tools."""
        if not probe.connected or not probe.tools:
            return []
        if os.getenv("SENTINEL_MCP_ENRICH", "true").lower() != "true":
            return []

        selected: list[str] = []
        for tool in probe.tools:
            low = tool.lower()
            if any(k in low for k in ("log", "error", "trace", "metric", "alert")) and len(selected) < 3:
                selected.append(tool)
        if not selected:
            return []

        async def _query(tool: str) -> dict[str, Any] | None:
            result = await self.call_tool(
                tool,
                {"service": service, "namespace": namespace, "limit": 10},
                session_id=probe.session_id,
            )
            if result is None:
                return None
            return {"tool": tool, "result": str(result)[:600]}

        gathered = await asyncio.gather(*(_query(t) for t in selected))
        return [item for item in gathered if item is not None]

    async def diagnose_connectivity(self) -> dict[str, object]:
        """Diagnostic report checking primary URL plus /mcp vs /sse fallback."""
        primary = await self.probe()
        if primary.connected:
            return {
                "connected": True,
                "url": self.url,
                "transport": "sse" if self.url.endswith("/sse") else "streamable_http",
                "tools": primary.tools,
                "detail": primary.detail,
            }

        base = self.url.removesuffix("/mcp").removesuffix("/sse").rstrip("/")
        alternates = [f"{base}/mcp", f"{base}/sse"]
        for alt_url in alternates:
            if alt_url == self.url:
                continue
            alt_probe = await SigNozMcpClient(url=alt_url, api_key=self.api_key).probe()
            if alt_probe.connected:
                return {
                    "connected": True,
                    "url": alt_url,
                    "transport": "sse" if alt_url.endswith("/sse") else "streamable_http",
                    "tools": alt_probe.tools,
                    "detail": f"Primary ({self.url}) failed ({primary.detail}); fallback succeeded at {alt_url}",
                }

        return {
            "connected": False,
            "url": self.url,
            "tools": [],
            "detail": primary.detail,
        }


if __name__ == "__main__":
    import json

    print(json.dumps(asyncio.run(SigNozMcpClient().diagnose_connectivity()), indent=2))
