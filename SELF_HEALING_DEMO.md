# Project Sentinel — Real Kubernetes Self-Healing Demo

This walkthrough reproduces **autonomous** and **approval-required** self-healing against real workloads running on `docker-desktop` (`demo` namespace). Follow [KUBERNETES_SETUP.md](KUBERNETES_SETUP.md) first so Sentinel (`sentinel-system`) and the 4 ride services (`demo`) are running and port-forwarded on `:4000` and `:3000`.

---

## Part 1: Confirm Healthy Baseline

Start the concurrent ride-booking traffic generator in a dedicated terminal:

```bash
cd /Users/jairam/Downloads/Sentinel-AI-main
RIDE_API_URL=http://localhost:30081 CONCURRENCY=2 DURATION_SECONDS=180 REQUEST_INTERVAL_MS=350 \
  node scripts/ride-load-test.mjs
```

**Expected output:** `requests=12 success=12 failed=0 p95=...ms`, and **http://localhost:3000** (`Observability & Map`) shows `docker-desktop Ready (v1.36.1)`, `4/4` healthy deployments, and `0` incidents.

---

## Part 2: Autonomous Live Recovery (`driver-service` Scaled to Zero)

Deliberately create a real Kubernetes outage on `driver-service` only:

```bash
kubectl scale deployment driver-service -n demo --replicas=0
kubectl get deployment driver-service -n demo
```

**What Sentinel Performs Automatically (~25 seconds end-to-end):**
1. **Detection (`~1–6s`):** Kubernetes workload monitor (`kubernetes-monitor`) detects `desiredReplicas: 0` (and `ride-gateway` reports failing downstream calls). An incident is opened automatically (`status: investigating`).
2. **Evidence & RCA:** Analyzer inspects `driver-service` Deployment, Pod states, Warning events, and logs via argument-array `kubectl`, identifies zero desired replicas, and checks `driver-service-recovery` (`minReplicas: 2`, `maxReplicas: 4`, allowed: `scale, restart, rollback`).
3. **Recovery Execution:** Analyzer runs `kubectl -n demo scale deployment driver-service --replicas=4` (`execution.mode: "live"`).
4. **Verification Before Closure:** Analyzer waits for `kubectl -n demo rollout status deployment/driver-service`, verifies `Ready replicas: 4/4 (available 4/4)`, waits the `20s` telemetry settle window (`> 15s` SLO window), confirms live HTTP telemetry is `healthy` (`errorRate < 5%`), and marks the incident **`resolved`**.

Verify in terminal:

```bash
kubectl get deployment driver-service -n demo
kubectl get pods -n demo -l app=driver-service
curl -s http://127.0.0.1:4000/api/incidents | python3 -m json.tool | head -n 60
```

**Expected output:** `driver-service   4/4   4   4`, 4 healthy `Running` pods, `execution.mode: "live"`, `verification.healthy: true`, `verification.simulated: false`, `status: "resolved"`.

---

## Part 3: Human-in-the-Loop Approval Gate (`pricing-service` Scaled to Zero)

Switch Sentinel into `approval_required` mode (via UI **Config & Security** or `curl`), then scale `pricing-service` to `0`:

```bash
curl -s -X PATCH http://127.0.0.1:4000/api/settings/remediation-mode \
  -H 'content-type: application/json' \
  -d '{"remediationMode":"approval_required"}'

kubectl scale deployment pricing-service -n demo --replicas=0
```

Wait ~6–10 seconds and verify **zero** recovery runs before approval:

```bash
kubectl get deployment pricing-service -n demo
# Expected: READY 0/0 (Sentinel does NOT scale until approved!)

INC_ID=$(curl -s http://127.0.0.1:4000/api/incidents | python3 -c "import sys,json; print(next(i['id'] for i in json.load(sys.stdin) if i['service']=='pricing-service' and i['status']=='awaiting_approval'))")
echo "Pending approval incident: $INC_ID"
```

Open **http://localhost:3000** and click **Approve safe action** (or approve via API):

```bash
curl -s -X POST "http://127.0.0.1:4000/api/incidents/${INC_ID}/approve" \
  -H 'content-type: application/json' \
  -d '{"operator":"Local SRE","note":"Approved pricing-service scale recovery"}'

kubectl get deployment pricing-service -n demo -w
```

**Expected output:** Immediately after approval, BullMQ dispatches the approved job, Sentinel runs `kubectl -n demo scale deployment pricing-service --replicas=4`, verifies `4/4` ready pods and fresh healthy telemetry, closes the incident as **`resolved`**, and records the approver + action in the **Reports** tab and SHA-256 audit log (`/api/audit/verify`).

Restore autonomous mode when finished:

```bash
curl -s -X PATCH http://127.0.0.1:4000/api/settings/remediation-mode \
  -H 'content-type: application/json' -d '{"remediationMode":"autonomous"}'
```

---

## Part 4: Objective Proof Checklist (Real vs. Simulated)

1. `/api/incidents/:id` shows `execution.mode === "live"` and `verification.simulated === false` (never `"simulate"` or `"sandbox"`).
2. `kubectl get events -n demo --sort-by=.lastTimestamp` shows genuine `ScalingReplicaSet` down (`2 -> 0`) and up (`0 -> 4`) events plus `SuccessfulCreate` for brand-new pod names.
3. `/api/audit/verify` returns `{"valid":true}` and records both `incident.k8s_auto_create`, `incident.approve` (when approval mode was tested), and `recovery.scale`.
4. `GET /api/reports` shows `outcome: "recovered"` with measured `beforeHealth` (`desiredReplicas: 0`) and `afterHealth` (`readyReplicas: 4`, `p95LatencyMs < 50ms`, `errorRate: 0%`).

