from __future__ import annotations

import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import yaml

from src.kubernetes import CommandResult, KubernetesClient, KubernetesEvidence
from src.live_telemetry import ServiceTelemetry
from src.mcp_client import McpProbe
from src.notifications import Escalation
from src.workflow import InvestigationInput, RecoveryLoopGuard, SentinelWorkflow, _LOOP_GUARD


class FakeKubernetes:
    def __init__(self, healthy: bool = True, crash_loop: bool = False) -> None:
        self.healthy = healthy
        self.crash_loop = crash_loop
        self.commands: list[tuple[str, ...]] = []

    async def inspect(self, namespace: str, deployment: str) -> KubernetesEvidence:
        return KubernetesEvidence(
            available=True,
            desired_replicas=2,
            available_replicas=0 if not self.healthy else 2,
            issue="Deployment has zero available replicas." if not self.healthy else None,
            pod_summary="checkout-service-abc: CrashLoopBackOff" if self.crash_loop else "checkout-service-abc: Running",
            log_tail="FATAL: intentional startup fault injected" if self.crash_loop else "connection refused",
            events="BackOff restarting failed container",
            detail="Synthetic Kubernetes evidence for test.",
        )

    async def run(self, *args: str) -> CommandResult:
        self.commands.append(args)
        return CommandResult(True, "deployment.apps/checkout-service scaled", "")

    async def verify_rollout(self, namespace: str, deployment: str) -> dict[str, object]:
        return {"healthy": self.healthy, "details": ["deployment successfully rolled out", "Ready replicas: 4/4."]}


class FakeNotifier:
    def __init__(self) -> None:
        self.called = False

    async def escalate(self, *_: object) -> Escalation:
        self.called = True
        return Escalation(True, True, ["slack"], ["Slack escalation delivered."])


class FakeLiveTelemetry:
    def __init__(self, health: str | list[str] = "critical") -> None:
        self.healths = [health] if isinstance(health, str) else health
        self.calls = 0

    async def get_service(self, service: str) -> ServiceTelemetry:
        health = self.healths[min(self.calls, len(self.healths) - 1)]
        self.calls += 1
        return ServiceTelemetry(service, health, 1_840, 25.0 if health == "critical" else 0.0, 40)


class WorkflowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        _LOOP_GUARD.reset()
        self.request = InvestigationInput(
            incident_id="INC-TEST-001",
            service="checkout-service",
            namespace="demo",
            severity="critical",
            signal="checkout unavailable",
        )
        self.probe = patch(
            "src.workflow.SigNozMcpClient.probe",
            new=AsyncMock(return_value=McpProbe(True, ["getLogs", "getMetrics"], "MCP tool catalog discovered")),
        )
        self.probe.start()

    def tearDown(self) -> None:
        self.probe.stop()
        _LOOP_GUARD.reset()

    async def test_simulation_never_claims_live_recovery_or_escalates(self) -> None:
        workflow = SentinelWorkflow(kubernetes=FakeKubernetes(), notifier=FakeNotifier(), live_telemetry=FakeLiveTelemetry())
        with patch.dict(os.environ, {"EXECUTION_MODE": "simulate", "KUBECTL_ENABLED": "false", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            result = await workflow.run(self.request)
        self.assertEqual(result["execution"]["mode"], "simulate")
        self.assertTrue(result["verification"]["simulated"])
        self.assertFalse(result["verification"]["healthy"])
        self.assertFalse(result["escalation"]["required"])

    async def test_live_scale_waits_for_rollout_before_closing(self) -> None:
        kubernetes = FakeKubernetes(healthy=True)
        workflow = SentinelWorkflow(kubernetes=kubernetes, notifier=FakeNotifier(), live_telemetry=FakeLiveTelemetry(["critical", "healthy"]))
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo", "SENTINEL_RECOVERY_REPLICAS": "4", "SENTINEL_VERIFY_SETTLE_SECONDS": "0"}):
            result = await workflow.run(self.request)
        self.assertEqual(result["plan"]["action"], "scale")
        self.assertEqual(result["execution"]["mode"], "live")
        self.assertTrue(result["verification"]["healthy"])
        self.assertFalse(result["escalation"]["required"])
        self.assertIn(("-n", "demo", "scale", "deployment", "checkout-service", "--replicas=4"), kubernetes.commands)

    async def test_approval_required_never_executes_kubernetes(self) -> None:
        kubernetes = FakeKubernetes(healthy=False)
        workflow = SentinelWorkflow(kubernetes=kubernetes, notifier=FakeNotifier(), live_telemetry=FakeLiveTelemetry())
        approval_request = InvestigationInput(
            "INC-TEST-003", "checkout-service", "demo", "critical", "checkout unavailable", approval_required=True
        )
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            result = await workflow.run(approval_request)
        self.assertEqual(result["execution"]["mode"], "approval_required")
        self.assertFalse(result["execution"]["success"])
        self.assertFalse(result["verification"]["healthy"])
        self.assertFalse(result["escalation"]["required"])
        self.assertEqual(kubernetes.commands, [])

    async def test_remediation_policy_can_only_narrow_the_action_allowlist(self) -> None:
        kubernetes = FakeKubernetes(healthy=True)

        async def policy(_: str, __: str) -> dict[str, object]:
            return {"name": "restart-only", "allowedActions": ["restart"], "minReplicas": 2, "maxReplicas": 3}

        kubernetes.remediation_policy = policy  # type: ignore[attr-defined]
        workflow = SentinelWorkflow(kubernetes=kubernetes, notifier=FakeNotifier(), live_telemetry=FakeLiveTelemetry("critical"))
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            result = await workflow.run(self.request)
        self.assertEqual(result["plan"]["action"], "none")
        self.assertFalse(result["safety"]["allowed"])
        self.assertEqual(result["execution"]["mode"], "blocked")
        self.assertEqual(kubernetes.commands, [])

    async def test_unsafe_namespace_escalates_to_a_human(self) -> None:
        notifier = FakeNotifier()
        workflow = SentinelWorkflow(kubernetes=FakeKubernetes(), notifier=notifier, live_telemetry=FakeLiveTelemetry())
        unsafe = InvestigationInput("INC-TEST-002", "checkout-service", "production", "critical", "checkout unavailable")
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            result = await workflow.run(unsafe)
        self.assertFalse(result["safety"]["allowed"])
        self.assertTrue(result["escalation"]["required"])
        self.assertTrue(notifier.called)

    async def test_crash_loop_rolls_back_to_the_last_healthy_revision(self) -> None:
        kubernetes = FakeKubernetes(healthy=True, crash_loop=True)
        workflow = SentinelWorkflow(kubernetes=kubernetes, notifier=FakeNotifier(), live_telemetry=FakeLiveTelemetry())
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            result = await workflow.run(self.request)
        self.assertEqual(result["plan"]["action"], "rollback")
        self.assertIn(("-n", "demo", "rollout", "undo", "deployment/checkout-service"), kubernetes.commands)

    def test_evidence_prefers_the_crashing_pod_over_a_healthy_rollout_pod(self) -> None:
        pods = json.dumps({
            "items": [
                {"metadata": {"name": "checkout-healthy"}, "status": {"containerStatuses": [{"state": {"running": {}}}]}},
                {"metadata": {"name": "checkout-crashing"}, "status": {"containerStatuses": [{"state": {"waiting": {"reason": "CrashLoopBackOff"}}}]}},
            ]
        })
        self.assertEqual(KubernetesClient._failing_pod_name(pods), "checkout-crashing")

    async def test_viewer_role_and_forbidden_namespaces_are_always_blocked(self) -> None:
        k8s = FakeKubernetes(healthy=True)
        notifier = FakeNotifier()
        workflow = SentinelWorkflow(kubernetes=k8s, notifier=notifier, live_telemetry=FakeLiveTelemetry("critical"))

        viewer_req = InvestigationInput("INC-AUTH-1", "driver-service", "demo", "critical", "down", actor_role="viewer")
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            viewer_res = await workflow.run(viewer_req)
        self.assertFalse(viewer_res["safety"]["allowed"])
        self.assertEqual(viewer_res["execution"]["mode"], "blocked")
        self.assertEqual(k8s.commands, [])

        for restricted_ns in ("default", "kube-system", "production", "sentinel-system"):
            bad_ns_req = InvestigationInput("INC-NS-1", "driver-service", restricted_ns, "critical", "down")
            with patch.dict(
                os.environ,
                {
                    "EXECUTION_MODE": "live",
                    "KUBECTL_ENABLED": "true",
                    "SENTINEL_ALLOWED_NAMESPACES": "demo,default,kube-system,production,sentinel-system",
                },
            ):
                ns_res = await workflow.run(bad_ns_req)
            self.assertFalse(ns_res["safety"]["allowed"], f"Namespace {restricted_ns} must be blocked")
            self.assertEqual(ns_res["execution"]["mode"], "blocked")
        self.assertEqual(k8s.commands, [])

    async def test_forbidden_actions_and_policy_replica_limits_are_enforced(self) -> None:
        workflow = SentinelWorkflow(kubernetes=FakeKubernetes(), notifier=FakeNotifier(), live_telemetry=FakeLiveTelemetry())
        policy = {"name": "driver-policy", "allowedActions": ["scale", "restart"], "minReplicas": 2, "maxReplicas": 4}
        with patch.dict(os.environ, {"EXECUTION_MODE": "live", "KUBECTL_ENABLED": "true", "SENTINEL_ALLOWED_NAMESPACES": "demo"}):
            low_replicas = workflow.validate(self.request, {"action": "scale", "replicas": 1}, policy)
            high_replicas = workflow.validate(self.request, {"action": "scale", "replicas": 6}, policy)
            bad_action = workflow.validate(self.request, {"action": "delete-pod", "replicas": None}, policy)
            disallowed_rollback = workflow.validate(self.request, {"action": "rollback", "replicas": None}, policy)
            valid_scale = workflow.validate(self.request, {"action": "scale", "replicas": 4}, policy)

        self.assertFalse(low_replicas["allowed"])
        self.assertFalse(high_replicas["allowed"])
        self.assertFalse(bad_action["allowed"])
        self.assertFalse(disallowed_rollback["allowed"])
        self.assertTrue(valid_scale["allowed"])

        with patch.dict(os.environ, {"SENTINEL_RECOVERY_REPLICAS": "8"}):
            clamped_plan = workflow.plan(
                self.request,
                workflow.plan.__annotations__ and None,  # unused placeholder avoided below
            ) if False else workflow.plan(
                self.request,
                __import__("src.workflow", fromlist=["TelemetrySnapshot"]).TelemetrySnapshot(
                    errorRate=50.0,
                    p95LatencyMs=3000,
                    cpuPercent=10.0,
                    traceCount=20,
                    source="sentinel-live",
                    kubernetes={"available": True, "desiredReplicas": 0, "availableReplicas": 0, "podSummary": "", "logTail": ""},
                ),
                "Deployment has zero desired replicas",
                policy=policy,
            )
        self.assertEqual(clamped_plan["action"], "scale")
        self.assertEqual(clamped_plan["replicas"], 4)

    async def test_failed_rollout_never_marks_verified_and_escalates(self) -> None:
        kubernetes = FakeKubernetes(healthy=False)
        notifier = FakeNotifier()
        telemetry = FakeLiveTelemetry(["critical", "critical", "critical"])
        workflow = SentinelWorkflow(kubernetes=kubernetes, notifier=notifier, live_telemetry=telemetry)
        with patch.dict(
            os.environ,
            {
                "EXECUTION_MODE": "live",
                "KUBECTL_ENABLED": "true",
                "SENTINEL_ALLOWED_NAMESPACES": "demo",
                "SENTINEL_VERIFY_SETTLE_SECONDS": "0",
            },
        ):
            result = await workflow.run(self.request)
        self.assertFalse(result["verification"]["healthy"])
        self.assertTrue(result["escalation"]["required"])
        self.assertTrue(notifier.called)

    async def test_shared_loop_guard_blocks_repeated_recoveries_across_instances(self) -> None:
        req = InvestigationInput("INC-LOOP-1", "driver-service", "demo", "critical", "down")
        for idx in range(3):
            wf = SentinelWorkflow(
                kubernetes=FakeKubernetes(healthy=True),
                notifier=FakeNotifier(),
                live_telemetry=FakeLiveTelemetry(["critical", "healthy"]),
            )
            with patch.dict(
                os.environ,
                {
                    "EXECUTION_MODE": "live",
                    "KUBECTL_ENABLED": "true",
                    "SENTINEL_ALLOWED_NAMESPACES": "demo",
                    "SENTINEL_VERIFY_SETTLE_SECONDS": "0",
                },
            ):
                res = await wf.run(InvestigationInput(f"INC-LOOP-{idx}", "driver-service", "demo", "critical", "down"))
            self.assertTrue(res["safety"]["allowed"])

        fourth_wf = SentinelWorkflow(
            kubernetes=FakeKubernetes(healthy=True),
            notifier=FakeNotifier(),
            live_telemetry=FakeLiveTelemetry(["critical", "healthy"]),
        )
        with patch.dict(
            os.environ,
            {
                "EXECUTION_MODE": "live",
                "KUBECTL_ENABLED": "true",
                "SENTINEL_ALLOWED_NAMESPACES": "demo",
                "SENTINEL_VERIFY_SETTLE_SECONDS": "0",
            },
        ):
            blocked = await fourth_wf.run(req)
        self.assertFalse(blocked["safety"]["allowed"])
        self.assertTrue(any("loop guard" in str(r).lower() for r in blocked["safety"]["reasons"]))

    async def test_real_subprocess_kubectl_live_recovery_and_failure(self) -> None:
        """Exercise KubernetesClient via create_subprocess_exec against an executable kubectl shim."""
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "replicas.txt"
            state_file.write_text("0", encoding="utf-8")
            log_file = Path(tmp) / "kubectl_invocations.log"
            kubectl_bin = Path(tmp) / "kubectl"
            kubectl_bin.write_text(
                f"""#!/usr/bin/env python3
import json, sys, pathlib
args = sys.argv[1:]
pathlib.Path({str(log_file)!r}).open("a").write(" ".join(args) + "\\n")
state = pathlib.Path({str(state_file)!r})
desired = int(state.read_text().strip())
if args[:4] == ["-n", "demo", "get", "deployment"] and args[-1] == "json":
    print(json.dumps({{
        "spec": {{"replicas": desired, "selector": {{"matchLabels": {{"app": "driver-service", "tier": "backend"}}}}}},
        "status": {{"availableReplicas": desired, "readyReplicas": desired, "updatedReplicas": desired}},
    }}))
elif args[:4] == ["-n", "demo", "get", "pods"]:
    items = [{{"metadata": {{"name": "driver-service-abc"}}, "status": {{"containerStatuses": [{{"state": {{"running": {{}}}}}}]}}}}] if desired > 0 else []
    print(json.dumps({{"items": items}}))
elif args[:4] == ["-n", "demo", "logs", "deployment/driver-service"]:
    print("driver-service healthy HTTP 200" if desired > 0 else "")
elif args[:4] == ["-n", "demo", "get", "events"]:
    print("LAST SEEN   TYPE      REASON\\n1m          Warning   ScalingReplicaSet   driver-service scaled down" if desired == 0 else "")
elif args[:4] == ["-n", "demo", "get", "remediationpolicies.sentinel.ai"]:
    print(json.dumps({{"items": [{{
        "metadata": {{"name": "driver-service-recovery"}},
        "spec": {{"target": {{"deployment": "driver-service"}}, "actions": {{"allowed": ["scale", "restart"], "scale": {{"minReplicas": 2, "maxReplicas": 4}}}}}}
    }}]}}))
elif args[:4] == ["-n", "demo", "scale", "deployment"] and "--replicas=" in args[-1]:
    new_rep = int(args[-1].split("=", 1)[1])
    state.write_text(str(new_rep))
    print(f"deployment.apps/driver-service scaled")
elif args[:4] == ["-n", "demo", "rollout", "status"]:
    if desired == 0:
        sys.stderr.write("error: deployment driver-service scaled to 0\\n")
        sys.exit(1)
    print('deployment "driver-service" successfully rolled out')
else:
    sys.exit(0)
""",
                encoding="utf-8",
            )
            kubectl_bin.chmod(kubectl_bin.stat().st_mode | stat.S_IXUSR)

            old_path = os.environ.get("PATH", "")
            with patch.dict(
                os.environ,
                {
                    "PATH": f"{tmp}:{old_path}",
                    "EXECUTION_MODE": "live",
                    "KUBECTL_ENABLED": "true",
                    "SENTINEL_ALLOWED_NAMESPACES": "demo",
                    "SENTINEL_RECOVERY_REPLICAS": "4",
                    "SENTINEL_VERIFY_SETTLE_SECONDS": "0",
                },
            ):
                k8s = KubernetesClient(enabled=True)
                wf = SentinelWorkflow(
                    kubernetes=k8s,
                    notifier=FakeNotifier(),
                    live_telemetry=FakeLiveTelemetry(["critical", "healthy"]),
                    loop_guard=RecoveryLoopGuard(),
                )
                req = InvestigationInput("INC-REAL-1", "driver-service", "demo", "critical", "p95=3100ms; errorRate=65%")
                result = await wf.run(req)

            invocations = log_file.read_text(encoding="utf-8")
            self.assertEqual(result["plan"]["action"], "scale")
            self.assertEqual(result["plan"]["replicas"], 4)
            self.assertEqual(result["execution"]["mode"], "live")
            self.assertTrue(result["execution"]["success"])
            self.assertTrue(result["verification"]["healthy"])
            self.assertIn("-n demo get pods -l app=driver-service,tier=backend -o json", invocations)
            self.assertIn("-n demo scale deployment driver-service --replicas=4", invocations)
            self.assertIn("-n demo rollout status deployment/driver-service", invocations)

    def test_kubernetes_manifests_and_rbac_are_valid_and_least_privilege(self) -> None:
        repo_root = Path(__file__).resolve().parents[3]
        for yaml_rel in (
            "charts/sentinel-ai/crds/remediationpolicies.sentinel.ai.yaml",
            "infra/k8s/sentinel-rbac.yaml",
            "infra/k8s/ride-demo.yaml",
            "infra/k8s/ride-demo-policies.yaml",
            "infra/k8s/checkout-service.yaml",
        ):
            docs = list(yaml.safe_load_all((repo_root / yaml_rel).read_text(encoding="utf-8")))
            self.assertTrue(len(docs) >= 1, f"Empty YAML file: {yaml_rel}")

        ride_docs = [d for d in yaml.safe_load_all((repo_root / "infra/k8s/ride-demo.yaml").read_text(encoding="utf-8")) if d]
        deployments = {d["metadata"]["name"]: d for d in ride_docs if d.get("kind") == "Deployment"}
        self.assertEqual(set(deployments.keys()), {"ride-gateway", "driver-service", "pricing-service", "payment-service"})
        for name, dep in deployments.items():
            self.assertEqual(dep["metadata"]["namespace"], "demo")
            self.assertGreaterEqual(dep["spec"].get("revisionHistoryLimit", 0), 1, f"{name} needs revisionHistoryLimit")

        policy_docs = [d for d in yaml.safe_load_all((repo_root / "infra/k8s/ride-demo-policies.yaml").read_text(encoding="utf-8")) if d]
        policies = {d["spec"]["target"]["deployment"]: d for d in policy_docs if d.get("kind") == "RemediationPolicy"}
        self.assertEqual(set(policies.keys()), {"ride-gateway", "driver-service", "pricing-service", "payment-service"})

        rbac_docs = [d for d in yaml.safe_load_all((repo_root / "infra/k8s/sentinel-rbac.yaml").read_text(encoding="utf-8")) if d]
        roles = [d for d in rbac_docs if d.get("kind") == "Role"]
        self.assertEqual(len(roles), 1)
        role_rules = roles[0]["rules"]
        apps_rule = {r_name: set(rule["verbs"]) for rule in role_rules if "apps" in rule["apiGroups"] for r_name in rule["resources"]}
        self.assertIn("watch", apps_rule["deployments"])
        self.assertIn("replicasets", apps_rule)
        self.assertIn("update", apps_rule["deployments/scale"])
        all_verbs = {v for rule in role_rules for v in rule["verbs"]}
        self.assertNotIn("delete", all_verbs)
        self.assertNotIn("*", all_verbs)

        helm_rbac = (repo_root / "charts/sentinel-ai/templates/serviceaccount-rbac.yaml").read_text(encoding="utf-8")
        self.assertIn('"replicasets"', helm_rbac)
        self.assertIn('"watch"', helm_rbac)
        self.assertNotIn("cluster-admin", helm_rbac)
        cluster_roles = [d for d in rbac_docs if d.get("kind") == "ClusterRole"]
        self.assertEqual(len(cluster_roles), 1)
        cr_rules = cluster_roles[0]["rules"]
        self.assertEqual(set(cr_rules[0]["resources"]), {"nodes", "namespaces"})
        self.assertEqual(set(cr_rules[0]["verbs"]), {"get", "list"})

    async def test_collect_overview_detects_nodes_pods_deployments_and_timeouts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            kubectl_bin = Path(tmp) / "kubectl"
            kubectl_bin.write_text(
                """#!/usr/bin/env python3
import json, sys, time
args = sys.argv[1:]
if "sleep-timeout" in args:
    time.sleep(2.5)
    sys.exit(0)
if args[:2] == ["version", "-o"]:
    print(json.dumps({"serverVersion": {"gitVersion": "v1.36.1"}}))
elif args[:2] == ["config", "current-context"]:
    print("docker-desktop")
elif args[:2] == ["get", "nodes"]:
    print(json.dumps({"items": [{
        "metadata": {"name": "docker-desktop"},
        "status": {
            "conditions": [{"type": "Ready", "status": "True"}, {"type": "MemoryPressure", "status": "False"}],
            "nodeInfo": {"kubeletVersion": "v1.36.1", "osImage": "Docker Desktop", "architecture": "arm64"},
            "allocatable": {"cpu": "4", "memory": "8Gi"},
        },
    }]}))
elif args[:2] == ["get", "namespaces"]:
    print(json.dumps({"items": [{"metadata": {"name": "demo"}, "status": {"phase": "Active"}}, {"metadata": {"name": "sentinel-system"}, "status": {"phase": "Active"}}]}))
elif args[:4] == ["-n", "demo", "get", "deployments"]:
    print(json.dumps({"items": [
        {"metadata": {"name": "driver-service"}, "spec": {"replicas": 0}, "status": {"readyReplicas": 0, "availableReplicas": 0, "updatedReplicas": 0}},
        {"metadata": {"name": "ride-gateway"}, "spec": {"replicas": 2}, "status": {"readyReplicas": 2, "availableReplicas": 2, "updatedReplicas": 2}},
    ]}))
elif args[:4] == ["-n", "demo", "get", "pods"]:
    print(json.dumps({"items": [
        {"metadata": {"name": "ride-gateway-ok", "labels": {"app": "ride-gateway"}}, "spec": {"nodeName": "docker-desktop"}, "status": {"phase": "Running", "containerStatuses": [{"ready": True, "restartCount": 0, "state": {"running": {}}}]}},
        {"metadata": {"name": "pricing-bad-img", "labels": {"app": "pricing-service"}}, "spec": {"nodeName": "docker-desktop"}, "status": {"phase": "Pending", "containerStatuses": [{"ready": False, "restartCount": 0, "state": {"waiting": {"reason": "ImagePullBackOff"}}}]}},
        {"metadata": {"name": "payment-crash", "labels": {"app": "payment-service"}}, "spec": {"nodeName": "docker-desktop"}, "status": {"phase": "Running", "containerStatuses": [{"ready": False, "restartCount": 4, "state": {"waiting": {"reason": "CrashLoopBackOff"}}}]}},
        {"metadata": {"name": "worker-pending", "labels": {"app": "worker"}}, "spec": {}, "status": {"phase": "Pending", "conditions": [{"type": "PodScheduled", "status": "False", "reason": "Unschedulable"}]}},
    ]}))
elif args[:4] == ["-n", "demo", "get", "services"]:
    print(json.dumps({"items": [{"metadata": {"name": "driver-service"}, "spec": {"type": "ClusterIP", "clusterIP": "10.96.0.10", "ports": [{"port": 8080, "targetPort": 8080}]}}]}))
elif args[:4] == ["-n", "demo", "get", "endpoints"]:
    print(json.dumps({"items": [{"metadata": {"name": "driver-service"}, "subsets": []}]}))
elif args[:4] == ["-n", "demo", "get", "remediationpolicies.sentinel.ai"]:
    print(json.dumps({"items": []}))
""",
                encoding="utf-8",
            )
            kubectl_bin.chmod(kubectl_bin.stat().st_mode | stat.S_IXUSR)

            old_path = os.environ.get("PATH", "")
            with patch.dict(os.environ, {"PATH": f"{tmp}:{old_path}", "KUBECTL_ENABLED": "true", "KUBECTL_TIMEOUT_SECONDS": "1"}):
                client = KubernetesClient(enabled=True)
                overview = await client.collect_overview(["demo"])
                self.assertTrue(overview["connected"])
                self.assertEqual(overview["context"], "docker-desktop")
                self.assertEqual(overview["serverVersion"], "v1.36.1")
                self.assertEqual(overview["summary"]["nodesReady"], 1)
                self.assertEqual(overview["summary"]["deploymentsTotal"], 2)
                self.assertEqual(overview["summary"]["podsRunning"], 1)
                self.assertEqual(overview["summary"]["podsUnhealthy"], 3)
                reasons = {f["reason"] for f in overview["summary"]["unhealthyFindings"]}
                self.assertTrue({"zero_replicas", "ImagePullBackOff", "CrashLoopBackOff", "Unschedulable"}.issubset(reasons))

                # Timeout handling verification
                timed_out = await client.run("sleep-timeout")
                self.assertFalse(timed_out.ok)
                self.assertIn("TimeoutError", timed_out.stderr)

            # Simulation disabled check
            disabled = await KubernetesClient(enabled=False).collect_overview(["demo"])
            self.assertFalse(disabled["connected"])
            self.assertEqual(disabled["pods"], [])


if __name__ == "__main__":
    unittest.main()
