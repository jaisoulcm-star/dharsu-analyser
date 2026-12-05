"""Typed Kubernetes evidence collection and recovery verification.

This module intentionally uses argument arrays with ``kubectl``. It never hands a
model-generated string to a shell, and it only inspects the service/namespace
already accepted by the workflow safety policy.
"""

from __future__ import annotations

import asyncio
import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any


@dataclass(slots=True)
class CommandResult:
    ok: bool
    stdout: str
    stderr: str


@dataclass(slots=True)
class KubernetesEvidence:
    available: bool
    desired_replicas: int | None
    available_replicas: int | None
    issue: str | None
    pod_summary: str
    log_tail: str
    events: str
    detail: str
    ready_replicas: int | None = None
    updated_replicas: int | None = None

    def as_dict(self) -> dict[str, object]:
        return {
            "available": self.available,
            "desiredReplicas": self.desired_replicas,
            "availableReplicas": self.available_replicas,
            "readyReplicas": self.ready_replicas,
            "updatedReplicas": self.updated_replicas,
            "issue": self.issue,
            "podSummary": self.pod_summary,
            "logTail": self.log_tail,
            "events": self.events,
            "detail": self.detail,
        }


class KubernetesClient:
    """Small local-cluster adapter used only after the safety gate permits work."""

    def __init__(self, enabled: bool | None = None) -> None:
        self.enabled = enabled if enabled is not None else os.getenv("KUBECTL_ENABLED", "false").lower() == "true"
        self.timeout_seconds = int(os.getenv("KUBECTL_TIMEOUT_SECONDS", "45"))

    async def inspect(self, namespace: str, deployment: str) -> KubernetesEvidence:
        if not self.enabled:
            return KubernetesEvidence(
                available=False,
                desired_replicas=None,
                available_replicas=None,
                issue=None,
                pod_summary="Kubernetes inspection disabled in simulation mode.",
                log_tail="",
                events="",
                detail="Set KUBECTL_ENABLED=true only for a team-owned demo cluster.",
            )

        deployment_result = await self.run("-n", namespace, "get", "deployment", deployment, "-o", "json")
        if not deployment_result.ok:
            return KubernetesEvidence(
                available=False,
                desired_replicas=None,
                available_replicas=None,
                issue="Deployment is unavailable to the Kubernetes API.",
                pod_summary="",
                log_tail="",
                events="",
                detail=self._short(deployment_result.stderr),
            )

        try:
            payload = json.loads(deployment_result.stdout)
        except json.JSONDecodeError:
            return KubernetesEvidence(False, None, None, "Deployment response was not valid JSON.", "", "", "", "Could not parse Kubernetes response.")

        spec = payload.get("spec", {}) if isinstance(payload, dict) else {}
        status = payload.get("status", {}) if isinstance(payload, dict) else {}
        desired = int(spec.get("replicas", 1))
        available = int(status.get("availableReplicas", 0))
        ready = int(status.get("readyReplicas", 0))
        updated = int(status.get("updatedReplicas", 0))
        match_labels = (spec.get("selector") or {}).get("matchLabels") or {}
        label_selector = (
            ",".join(f"{k}={v}" for k, v in sorted(match_labels.items()))
            if isinstance(match_labels, dict) and match_labels
            else f"app={deployment}"
        )
        pods = await self.run("-n", namespace, "get", "pods", "-l", label_selector, "-o", "json")
        pod_summary = self._pod_summary(pods.stdout) if pods.ok else self._short(pods.stderr)
        failing_pod = self._failing_pod_name(pods.stdout) if pods.ok else None
        if failing_pod:
            # `logs deployment/...` can choose an old, healthy pod during a rolling
            # failure. Prefer the failed pod's previous container logs so the agent
            # sees the actual startup error that led to the alert.
            logs = await self.run("-n", namespace, "logs", failing_pod, "--previous", "--tail=30")
            if not logs.ok:
                logs = await self.run("-n", namespace, "logs", failing_pod, "--tail=30")
        else:
            logs = await self.run("-n", namespace, "logs", f"deployment/{deployment}", "--tail=30")
        events = await self.run("-n", namespace, "get", "events", "--sort-by=.lastTimestamp", "--field-selector", "type=Warning")
        if events.ok:
            scoped = [line for line in events.stdout.splitlines() if deployment in line]
            events_text = "\n".join(scoped[-15:]) if scoped else ""
        else:
            events_text = events.stderr

        issue: str | None = None
        if desired == 0:
            issue = "Deployment has zero desired replicas; the service is down."
        elif "ImagePullBackOff" in pod_summary or "ErrImagePull" in pod_summary:
            issue = "One or more pods failed image pull (ImagePullBackOff / ErrImagePull)."
        elif "CrashLoopBackOff" in pod_summary:
            issue = "One or more pods are in CrashLoopBackOff."
        elif "OOMKilled" in pod_summary:
            issue = "One or more pods terminated due to OOMKilled."
        elif "Pending" in pod_summary:
            issue = "One or more pods are Pending scheduling."
        elif available < desired or ready < desired:
            issue = f"Only {min(available, ready)}/{desired} deployment replicas are ready/available."

        return KubernetesEvidence(
            available=True,
            desired_replicas=desired,
            available_replicas=available,
            issue=issue,
            pod_summary=pod_summary,
            log_tail=self._short(logs.stdout if logs.ok else logs.stderr, 900),
            events=self._short(events_text, 900),
            detail="Kubernetes deployment, pod status, logs, and warning events collected.",
            ready_replicas=ready,
            updated_replicas=updated,
        )

    async def verify_rollout(self, namespace: str, deployment: str) -> dict[str, object]:
        if not self.enabled:
            return {"healthy": True, "details": ["Simulation mode: no Kubernetes rollout was requested."]}
        rollout = await self.run("-n", namespace, "rollout", "status", f"deployment/{deployment}", f"--timeout={self.timeout_seconds}s")
        evidence = await self.inspect(namespace, deployment)
        desired = evidence.desired_replicas or 0
        available = evidence.available_replicas or 0
        ready = evidence.ready_replicas if evidence.ready_replicas is not None else available
        healthy = (
            rollout.ok
            and evidence.available
            and desired >= 1
            and available >= desired
            and ready >= desired
            and not evidence.issue
        )
        details = [
            self._short(rollout.stdout if rollout.ok else rollout.stderr),
            f"Ready replicas: {ready}/{desired} (available {available}/{desired}).",
        ]
        if evidence.issue:
            details.append(evidence.issue)
        return {"healthy": healthy, "details": [detail for detail in details if detail]}

    async def preflight(self, namespace: str) -> dict[str, object]:
        """Verify kubectl connectivity and namespace-scoped access without shell execution."""
        if not self.enabled:
            return {"enabled": False, "reachable": False, "namespace": namespace, "detail": "KUBECTL_ENABLED is false"}
        check = await self.run("-n", namespace, "auth", "can-i", "patch", "deployments.apps")
        return {
            "enabled": True,
            "reachable": check.ok,
            "namespace": namespace,
            "detail": self._short(check.stdout or check.stderr) or "ok",
        }

    async def collect_overview(self, namespaces: list[str] | None = None) -> dict[str, object]:
        """Collect real Kubernetes cluster, node, namespace, deployment, pod, service, and policy state."""
        checked_at = datetime.now(timezone.utc).isoformat()
        target_namespaces = [ns.strip() for ns in (namespaces or ["demo"]) if ns.strip()]
        empty_summary = {
            "nodesReady": 0,
            "nodesTotal": 0,
            "namespacesTotal": 0,
            "deploymentsHealthy": 0,
            "deploymentsTotal": 0,
            "podsRunning": 0,
            "podsUnhealthy": 0,
            "servicesTotal": 0,
            "unhealthyFindings": [],
        }
        if not self.enabled:
            return {
                "enabled": False,
                "connected": False,
                "context": None,
                "serverVersion": None,
                "checkedAt": checked_at,
                "error": "KUBECTL_ENABLED is false (simulation mode); enable live mode to monitor Kubernetes.",
                "nodes": [],
                "namespaces": [],
                "deployments": [],
                "pods": [],
                "services": [],
                "policies": [],
                "summary": empty_summary,
            }

        ver_res, ctx_res = await asyncio.gather(
            self.run("version", "-o", "json"),
            self.run("config", "current-context"),
        )
        if not ver_res.ok:
            return {
                "enabled": True,
                "connected": False,
                "context": ctx_res.stdout.strip() or None,
                "serverVersion": None,
                "checkedAt": checked_at,
                "error": self._short(ver_res.stderr or "Unable to connect to Kubernetes API server"),
                "nodes": [],
                "namespaces": [],
                "deployments": [],
                "pods": [],
                "services": [],
                "policies": [],
                "summary": empty_summary,
            }

        server_version: str | None = None
        try:
            ver_json = json.loads(ver_res.stdout)
            server_info = ver_json.get("serverVersion") or {}
            server_version = str(server_info.get("gitVersion") or "") or None
        except json.JSONDecodeError:
            server_version = None

        context_name = ctx_res.stdout.strip() if ctx_res.ok and ctx_res.stdout.strip() else "in-cluster"

        nodes_res, ns_res = await asyncio.gather(
            self.run("get", "nodes", "-o", "json"),
            self.run("get", "namespaces", "-o", "json"),
        )
        nodes: list[dict[str, object]] = []
        findings: list[dict[str, object]] = []
        if nodes_res.ok:
            try:
                for node in json.loads(nodes_res.stdout).get("items", []):
                    meta = node.get("metadata", {})
                    status = node.get("status", {})
                    info = status.get("nodeInfo", {})
                    alloc = status.get("allocatable", {})
                    conditions = status.get("conditions", [])
                    ready_cond = next((c for c in conditions if c.get("type") == "Ready"), {})
                    node_ready = ready_cond.get("status") == "True"
                    pressure = [
                        str(c.get("type"))
                        for c in conditions
                        if c.get("type") in {"MemoryPressure", "DiskPressure", "PIDPressure"} and c.get("status") == "True"
                    ]
                    node_name = str(meta.get("name", "unknown"))
                    nodes.append({
                        "name": node_name,
                        "ready": node_ready,
                        "status": "Ready" if node_ready else "NotReady",
                        "pressureConditions": pressure,
                        "kubeletVersion": str(info.get("kubeletVersion", "")),
                        "osImage": str(info.get("osImage", "")),
                        "architecture": str(info.get("architecture", "")),
                        "cpuAllocatable": str(alloc.get("cpu", "")),
                        "memoryAllocatable": str(alloc.get("memory", "")),
                    })
                    if not node_ready or pressure:
                        findings.append({
                            "kind": "Node",
                            "namespace": "cluster",
                            "name": node_name,
                            "service": node_name,
                            "severity": "critical" if not node_ready else "high",
                            "reason": "node_unhealthy",
                            "signal": f"Node {node_name} not ready or under pressure ({', '.join(pressure) or 'Ready=False'})",
                        })
            except (json.JSONDecodeError, TypeError, AttributeError):
                pass

        ns_list: list[dict[str, object]] = []
        if ns_res.ok:
            try:
                for item in json.loads(ns_res.stdout).get("items", []):
                    ns_list.append({
                        "name": str(item.get("metadata", {}).get("name", "")),
                        "status": str(item.get("status", {}).get("phase", "Active")),
                        "createdAt": str(item.get("metadata", {}).get("creationTimestamp", "")),
                    })
            except (json.JSONDecodeError, TypeError, AttributeError):
                pass

        deployments: list[dict[str, object]] = []
        pods: list[dict[str, object]] = []
        services: list[dict[str, object]] = []
        policies: list[dict[str, object]] = []

        for ns in target_namespaces:
            dep_res, pod_res, svc_res, ep_res, pol_res = await asyncio.gather(
                self.run("-n", ns, "get", "deployments", "-o", "json"),
                self.run("-n", ns, "get", "pods", "-o", "json"),
                self.run("-n", ns, "get", "services", "-o", "json"),
                self.run("-n", ns, "get", "endpoints", "-o", "json"),
                self.run("-n", ns, "get", "remediationpolicies.sentinel.ai", "-o", "json"),
            )

            policy_by_dep: dict[str, dict[str, object]] = {}
            if pol_res.ok:
                try:
                    for item in json.loads(pol_res.stdout).get("items", []):
                        spec = item.get("spec", {})
                        dep_target = str(spec.get("target", {}).get("deployment", ""))
                        actions = spec.get("actions", {})
                        scale = actions.get("scale", {})
                        pol_entry = {
                            "name": str(item.get("metadata", {}).get("name", "")),
                            "namespace": ns,
                            "deployment": dep_target,
                            "allowedActions": list(actions.get("allowed", [])),
                            "minReplicas": scale.get("minReplicas"),
                            "maxReplicas": scale.get("maxReplicas"),
                        }
                        policies.append(pol_entry)
                        if dep_target:
                            policy_by_dep[dep_target] = pol_entry
                except (json.JSONDecodeError, TypeError, AttributeError):
                    pass

            dep_rows: list[dict[str, object]] = []
            if dep_res.ok:
                try:
                    for dep in json.loads(dep_res.stdout).get("items", []):
                        dep_meta = dep.get("metadata", {})
                        dep_name = str(dep_meta.get("name", ""))
                        spec = dep.get("spec", {})
                        status = dep.get("status", {})
                        desired = int(spec.get("replicas", 0) or 0)
                        ready = int(status.get("readyReplicas", 0) or 0)
                        available = int(status.get("availableReplicas", 0) or 0)
                        updated = int(status.get("updatedReplicas", 0) or 0)
                        dep_healthy = desired >= 1 and ready >= desired and available >= desired
                        dep_issue: str | None = None
                        if desired == 0:
                            dep_issue = f"Deployment {dep_name} in {ns} has 0 desired replicas"
                        elif ready < desired or available < desired:
                            dep_issue = f"Deployment {dep_name} in {ns} has {min(ready, available)}/{desired} ready replicas"
                        dep_age_seconds = 9999.0
                        created_raw = str(dep_meta.get("creationTimestamp", ""))
                        if created_raw:
                            try:
                                created_dt = datetime.fromisoformat(created_raw.replace("Z", "+00:00"))
                                dep_age_seconds = max(0.0, (datetime.now(timezone.utc) - created_dt).total_seconds())
                            except ValueError:
                                dep_age_seconds = 9999.0
                        pol = policy_by_dep.get(dep_name)
                        row = {
                            "name": dep_name,
                            "namespace": ns,
                            "desiredReplicas": desired,
                            "readyReplicas": ready,
                            "availableReplicas": available,
                            "updatedReplicas": updated,
                            "healthy": dep_healthy,
                            "issue": dep_issue,
                            "policyName": pol["name"] if pol else None,
                            "allowedActions": pol["allowedActions"] if pol else ["scale", "restart", "rollback"],
                            "_ageSeconds": dep_age_seconds,
                        }
                        deployments.append({k: v for k, v in row.items() if k != "_ageSeconds"})
                        dep_rows.append(row)
                except (json.JSONDecodeError, TypeError, AttributeError):
                    pass

            unhealthy_pod_services: set[str] = set()
            if pod_res.ok:
                try:
                    for pod in json.loads(pod_res.stdout).get("items", []):
                        meta = pod.get("metadata", {})
                        status = pod.get("status", {})
                        spec = pod.get("spec", {})
                        labels = meta.get("labels", {})
                        pod_name = str(meta.get("name", ""))
                        svc_label = str(labels.get("app") or labels.get("app.kubernetes.io/component") or pod_name)
                        phase = str(status.get("phase", "Unknown"))
                        containers = (status.get("initContainerStatuses", []) or []) + (status.get("containerStatuses", []) or [])
                        restarts = sum(int(c.get("restartCount", 0) or 0) for c in containers)
                        all_ready = bool(containers) and all(bool(c.get("ready", False)) for c in (status.get("containerStatuses", []) or []))
                        reason = phase
                        for c in containers:
                            st = c.get("state", {})
                            waiting = st.get("waiting", {}).get("reason")
                            terminated = st.get("terminated", {}).get("reason")
                            last_term = c.get("lastState", {}).get("terminated", {}).get("reason")
                            if waiting:
                                reason = str(waiting)
                                break
                            if terminated and terminated != "Completed":
                                reason = str(terminated)
                                break
                            if restarts >= 3 and last_term:
                                reason = f"Restarts({restarts}, {last_term})"
                                break
                        if phase == "Pending":
                            for cond in status.get("conditions", []) or []:
                                if cond.get("status") == "False" and cond.get("reason"):
                                    reason = str(cond.get("reason"))
                                    break
                        pod_healthy = (phase == "Running" and all_ready and restarts < 3 and reason == "Running") or phase == "Succeeded"
                        pods.append({
                            "name": pod_name,
                            "namespace": ns,
                            "service": svc_label,
                            "phase": phase,
                            "ready": all_ready,
                            "restarts": restarts,
                            "reason": reason,
                            "nodeName": str(spec.get("nodeName", "")),
                            "createdAt": str(meta.get("creationTimestamp", "")),
                            "healthy": pod_healthy,
                        })
                        if not pod_healthy and svc_label not in unhealthy_pod_services and not meta.get("deletionTimestamp"):
                            bad_reason = reason in {
                                "CrashLoopBackOff",
                                "ImagePullBackOff",
                                "ErrImagePull",
                                "OOMKilled",
                                "CreateContainerConfigError",
                                "Unschedulable",
                            } or phase == "Failed" or restarts >= 3
                            if bad_reason:
                                unhealthy_pod_services.add(svc_label)
                                findings.append({
                                    "kind": "Pod",
                                    "namespace": ns,
                                    "name": pod_name,
                                    "service": svc_label,
                                    "severity": "critical" if reason in {"CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "OOMKilled"} else "high",
                                    "reason": reason,
                                    "signal": f"Pod {pod_name} ({svc_label}) in {ns} unhealthy: phase={phase}, reason={reason}, restarts={restarts}",
                                })
                except (json.JSONDecodeError, TypeError, AttributeError):
                    pass

            rollout_grace = float(os.getenv("SENTINEL_K8S_ROLLOUT_GRACE_SECONDS", "25"))
            for row in dep_rows:
                dep_issue = row.get("issue")
                if not dep_issue:
                    continue
                dep_name = str(row["name"])
                desired = int(row["desiredReplicas"])  # type: ignore[arg-type]
                available = int(row["availableReplicas"])  # type: ignore[arg-type]
                age_sec = float(row.get("_ageSeconds", 9999.0))  # type: ignore[arg-type]
                if desired == 0 or dep_name in unhealthy_pod_services or age_sec >= rollout_grace:
                    findings.append({
                        "kind": "Deployment",
                        "namespace": ns,
                        "name": dep_name,
                        "service": dep_name,
                        "severity": "critical" if desired == 0 or available == 0 else "high",
                        "reason": "zero_replicas" if desired == 0 else "unavailable_replicas",
                        "signal": str(dep_issue),
                    })

            ep_ready_counts: dict[str, int] = {}
            if ep_res.ok:
                try:
                    for ep in json.loads(ep_res.stdout).get("items", []):
                        ep_name = str(ep.get("metadata", {}).get("name", ""))
                        ready_count = sum(len(s.get("addresses", []) or []) for s in (ep.get("subsets") or []))
                        ep_ready_counts[ep_name] = ready_count
                except (json.JSONDecodeError, TypeError, AttributeError):
                    pass

            if svc_res.ok:
                try:
                    for svc in json.loads(svc_res.stdout).get("items", []):
                        svc_name = str(svc.get("metadata", {}).get("name", ""))
                        spec = svc.get("spec", {})
                        ports = [f"{p.get('port')}->{p.get('targetPort')}" for p in (spec.get("ports") or [])]
                        ready_eps = ep_ready_counts.get(svc_name, 0)
                        cluster_ip = str(spec.get("clusterIP", ""))
                        svc_healthy = ready_eps > 0 or cluster_ip == "None"
                        services.append({
                            "name": svc_name,
                            "namespace": ns,
                            "type": str(spec.get("type", "ClusterIP")),
                            "clusterIP": cluster_ip,
                            "ports": ports,
                            "readyEndpoints": ready_eps,
                            "healthy": svc_healthy,
                        })
                except (json.JSONDecodeError, TypeError, AttributeError):
                    pass

        return {
            "enabled": True,
            "connected": True,
            "context": context_name,
            "serverVersion": server_version,
            "checkedAt": checked_at,
            "error": None,
            "nodes": nodes,
            "namespaces": ns_list,
            "deployments": deployments,
            "pods": pods,
            "services": services,
            "policies": policies,
            "summary": {
                "nodesReady": sum(1 for n in nodes if n["ready"]),
                "nodesTotal": len(nodes),
                "namespacesTotal": len(ns_list),
                "deploymentsHealthy": sum(1 for d in deployments if d["healthy"]),
                "deploymentsTotal": len(deployments),
                "podsRunning": sum(1 for p in pods if p["healthy"]),
                "podsUnhealthy": sum(1 for p in pods if not p["healthy"]),
                "servicesTotal": len(services),
                "unhealthyFindings": findings,
            },
        }

    async def remediation_policy(self, namespace: str, deployment: str) -> dict[str, object] | None:
        """Read the namespaced Sentinel policy that targets this deployment.

        A missing CRD or insufficient RBAC is intentionally treated as no policy;
        the global allowlist still applies. A policy can only narrow actions and
        scale bounds, never expand them.
        """
        if not self.enabled:
            return None
        result = await self.run("-n", namespace, "get", "remediationpolicies.sentinel.ai", "-o", "json")
        if not result.ok:
            return None
        try:
            items = json.loads(result.stdout).get("items", [])
            for item in items:
                spec = item.get("spec", {})
                target = spec.get("target", {})
                if target.get("deployment") != deployment:
                    continue
                actions = spec.get("actions", {})
                allowed = [action for action in actions.get("allowed", []) if action in {"scale", "restart", "rollback"}]
                scale = actions.get("scale", {})
                return {
                    "name": item.get("metadata", {}).get("name", "unnamed-policy"),
                    "allowedActions": allowed,
                    "minReplicas": scale.get("minReplicas"),
                    "maxReplicas": scale.get("maxReplicas"),
                }
        except (json.JSONDecodeError, AttributeError, TypeError):
            return None
        return None

    async def run(self, *args: str) -> CommandResult:
        try:
            process = await asyncio.create_subprocess_exec(
                "kubectl", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
            )
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=self.timeout_seconds)
            return CommandResult(process.returncode == 0, stdout.decode(errors="replace"), stderr.decode(errors="replace"))
        except (FileNotFoundError, asyncio.TimeoutError) as exc:
            return CommandResult(False, "", f"kubectl unavailable: {exc.__class__.__name__}")

    @staticmethod
    def _short(value: str, limit: int = 450) -> str:
        compact = " ".join(value.split())
        return compact[:limit]

    @staticmethod
    def _pod_summary(value: str) -> str:
        try:
            items = json.loads(value).get("items", [])
            states: list[str] = []
            for pod in items:
                name = pod.get("metadata", {}).get("name", "unknown")
                containers: list[dict[str, Any]] = pod.get("status", {}).get("containerStatuses", [])
                reasons = [
                    status.get("state", {}).get("waiting", {}).get("reason")
                    or status.get("state", {}).get("terminated", {}).get("reason")
                    or "Running"
                    for status in containers
                ]
                states.append(f"{name}: {', '.join(str(reason) for reason in reasons)}")
            return "; ".join(states) or "No pods found for deployment label."
        except (json.JSONDecodeError, AttributeError):
            return "Pod status could not be parsed."

    @staticmethod
    def _failing_pod_name(value: str) -> str | None:
        """Return the first pod whose container is waiting or terminated unexpectedly."""
        try:
            items = json.loads(value).get("items", [])
            for pod in items:
                statuses: list[dict[str, Any]] = pod.get("status", {}).get("containerStatuses", [])
                for status in statuses:
                    state = status.get("state", {})
                    waiting = state.get("waiting", {}).get("reason")
                    terminated = state.get("terminated", {}).get("reason")
                    if waiting or (terminated and terminated != "Completed"):
                        return str(pod.get("metadata", {}).get("name", "")) or None
        except (json.JSONDecodeError, AttributeError):
            return None
        return None
