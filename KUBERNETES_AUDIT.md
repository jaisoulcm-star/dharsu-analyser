# Project Sentinel — Kubernetes Self-Healing Audit Report

**Cluster Inspected:** `docker-desktop` (`v1.36.1`, `linuxkit arm64`, Node status `Ready`), Docker context `desktop-linux`, Helm `v4.3.2`, Kustomize `v5.8.1`.  
**Initial Cluster Workloads:** Only `default`, `kube-system`, `kube-public`, and `kube-node-lease` namespaces present; neither `sentinel-system` nor `demo` has been deployed yet.

---

## 1. Architecture & Technology Stack Inspected

- **Control Plane (`apps/api`, TypeScript / Fastify, `:4000`):** Telemetry ingestion (`/api/telemetry/ingest`), incident store, threshold & MAD/slope anomaly detector, 10-scenario failure simulator, Postgres persistence (with in-memory fallback), postmortem generator, SHA-256 audit chain, RBAC, and WorkflowQueue.
- **AI Analyzer & Executor (`apps/analyzer`, Python 3.12 / FastAPI, `:8001`):** 6-agent `SentinelWorkflow` pipeline, Google Gemini REST `v1beta` client with deterministic fallback, bounded `KubernetesClient` (`asyncio.create_subprocess_exec("kubectl", ...)`), and evaluation/benchmarking framework.
- **Command Console (`apps/dashboard`, Next.js 15 App Router, `:3000`):** Client UI proxying `/api/[...path]` to the Fastify API.
- **Workload Demo (`apps/ride-services`, Node 20 HTTP services):** `ride-gateway`, `driver-service`, `pricing-service`, and `payment-service` posting request telemetry & 10s heartbeats to `SENTINEL_TELEMETRY_URL`.
- **Deployment Assets:** Helm chart (`charts/sentinel-ai/` with `RemediationPolicy` CRD), Dockerfiles (`apps/api/Dockerfile`, `apps/analyzer/Dockerfile`, `apps/dashboard/Dockerfile`, `apps/ride-services/Dockerfile`), and standalone K8s manifests (`infra/k8s/`).

---

## 2. What Already Works

- Bounded `kubectl` subprocess invocation using argument arrays (never shell strings) in `apps/analyzer/src/kubernetes.py`.
- Safe action allowlist (`scale`, `restart`, `rollback`, `none`), namespace allowlist, forbidden-namespace hard-block (`default`, `kube-system`, `production`, `sentinel-system`), production freeze check, viewer role rejection, and `RemediationPolicy` action/replica bounds checking in `apps/analyzer/src/workflow.py`.
- Updated RBAC verbs (`watch` on `deployments`, `update` on `deployments/scale`, `get`/`list`/`watch` on `replicasets`) in `charts/sentinel-ai/templates/serviceaccount-rbac.yaml` and `infra/k8s/sentinel-rbac.yaml`.
- Per-service `RemediationPolicy` definitions in `infra/k8s/ride-demo-policies.yaml` and `revisionHistoryLimit: 3` in `infra/k8s/ride-demo.yaml`.
- Approval gate (`approval_required`), human approve/reject endpoints, rollback/verify workflow, and SHA-256 audit trail.

---

## 3. Genuine Gaps Found Preventing Full Real Kubernetes Self-Healing

1. **No Real-Time Kubernetes Cluster / Node / Pod / Deployment / Service Monitoring Endpoint:**
   - `KubernetesClient` (`apps/analyzer/src/kubernetes.py`) only inspects a single deployment reactively *after* an incident is already open.
   - Sentinel lacks real monitoring functions for **Cluster status**, **Node health** (`Ready`, `MemoryPressure`, `DiskPressure`, `PIDPressure`), **Namespace status**, **Pod restart counts**, **`ImagePullBackOff`**, **`Pending` scheduling failures**, **`OOMKilled`**, **Deployment availability/replicas across a namespace**, and **Service / Endpoints health**.
2. **No Automatic Background Kubernetes Workload Failure Watcher:**
   - Without HTTP traffic from `ride-load-test.mjs` failing, Kubernetes failures such as scaling a Deployment to `0` (`driver-service`), `ImagePullBackOff`, `Pending` pods, or high pod `restartCount` are **never detected** until heartbeats expire (25s) or are **completely missed** for Pods that never sent HTTP telemetry (e.g., `ImagePullBackOff`, `Pending`, or non-instrumented services).
   - A real periodic Kubernetes watcher polling Analyzer's live cluster monitor and auto-creating correlated incidents (only inside authorized non-system namespaces such as `demo`) is missing.
3. **RBAC Missing Cluster Read-Only `nodes`/`namespaces` & Namespaced `services`/`endpoints` Read Access:**
   - `Node` and `Namespace` objects are cluster-scoped in Kubernetes, so namespaced `Role` bindings cannot query node health or namespace status. Adding a minimal read-only (`get`, `list`) `ClusterRole`/`ClusterRoleBinding` limited strictly to `nodes` and `namespaces` (zero cluster-wide pod/deployment/secret/write access) plus namespaced `get`/`list` on `services` and `endpoints` inside `demo` is required for live monitoring.
4. **Live Dashboard Displays No Real Kubernetes Cluster/Pod/Deployment State:**
   - `apps/dashboard/components/sentinel-console.tsx` renders telemetry services and SVG dependency edges, but has **no view or table** showing actual Cluster connection state, Nodes, Namespaces, Running vs. Unhealthy Pods (phases, restarts, waiting reasons), Deployment replica counts (`desired`/`ready`/`available`), Services/Endpoints, or live `RemediationPolicy` records.
5. **Helm API Pod Missing Execution Mode Visibility & K8s Poller Config + `kubectl` Skew in Analyzer Image:**
   - `charts/sentinel-ai/templates/api.yaml` does not pass `analyzer.executionMode`, `analyzer.kubectlEnabled`, or Kubernetes watch polling settings from `configmap.yaml`, causing the API/dashboard to report `simulate` even when `analyzer.executionMode=live` is configured.
   - `apps/analyzer/Dockerfile` specifies `KUBECTL_VERSION=v1.34.1`, which is two minor versions behind the local Kubernetes cluster `v1.36.1`; updating to `v1.35.0` keeps `kubectl` within +/-1 minor version skew.
6. **Dashboard Toast Notification & API Error Handling:**
   - `load()` in `sentinel-console.tsx` resets the toast banner to `"Live control plane connected"` every 4 seconds (clobbering action feedback) and does not surface a clear API error indicator when `/api/k8s/status` or `/api/dashboard` fails.
7. **Live Cluster Deployment & Demonstration Not Yet Executed:**
   - None of the 4 Docker images (`sentinel-ai/api:local`, `sentinel-ai/analyzer:local`, `sentinel-ai/dashboard:local`, `sentinel-ride-service:v3`) have been built into Docker Desktop, nor has Sentinel or `ride-demo` been deployed and verified end-to-end inside `docker-desktop`.

---

## 4. Planned Remediations

1. Extend `KubernetesClient` + FastAPI Analyzer (`GET /k8s/overview`) to report real cluster info, nodes, namespaces, deployments, pods (restarts, `CrashLoopBackOff`, `ImagePullBackOff`, `Pending`, `OOMKilled`), services/endpoints, and `RemediationPolicy` objects.
2. Add read-only `nodes`/`namespaces` `ClusterRole` + namespaced `services`/`endpoints` `Role` in Helm RBAC templates and `infra/k8s/sentinel-rbac.yaml`, and align `KUBECTL_VERSION=v1.35.0` + `api.yaml` env vars.
3. Add a continuous Kubernetes workload monitor loop in `apps/api/src/app.ts` that updates real K8s state on `DashboardSnapshot`, auto-detects unhealthy workloads in `allowedNamespaces`, deduplicates/correlates alerts, and runs bounded recovery + verification.
4. Update `apps/dashboard/components/sentinel-console.tsx` with a real Kubernetes Cluster & Workloads dashboard section (strictly rendering live API/K8s data and explicit error/offline states, never fake data).
5. Expand unit and integration tests for cluster/node/pod/deployment detection, RBAC, approval workflow, execution, verification, and error/timeout handling, then run all tests.
6. Build all 4 Docker images, deploy to `docker-desktop` Kubernetes via Helm, execute live `driver-service` scale-to-0 autonomous + approval-required recovery demonstrations, and document everything in `KUBERNETES_SETUP.md`, `SELF_HEALING_DEMO.md`, and `TROUBLESHOOTING.md`.

---

## 5. Additional Findings Caught & Fixed During Live Cluster Testing (`docker-desktop` `v1.36.1`)

1. **BullMQ `jobId` Deduplication Dropped Approved Re-Dispatches:** Reusing `jobId: incident.id` (`apps/api/src/queue.ts`) caused Redis/BullMQ to ignore the second `queue.dispatch(approved)` call after human approval. Fixed using unique per-dispatch job IDs (`${incident.id}-${incident.status}-${approval}-${timestamp}`).
2. **Cold Cluster Postgres Startup Race:** Because `api` booted faster than `postgres:16-alpine` `initdb` (~6s), single-shot connection dropped to `memory-fallback`. Fixed with `PostgresPersistence.start()` retry loops (`SENTINEL_PG_CONNECT_RETRIES=12`), yielding `"persistence":"postgres"`.
3. **25s Rollout Startup Grace Window:** Immediate polling during `kubectl apply` reacted to normal `0/2` container initialization. Added `SENTINEL_K8S_ROLLOUT_GRACE_SECONDS=25` for `desired >= 1` while preserving instant detection for `desired == 0`, `CrashLoopBackOff`, `ImagePullBackOff`, and `Unschedulable`.
4. **MAD Statistical Noise Floor & Scoped Events:** Added minimum significance thresholds (`250ms` latency, `2%` error rate) in `store.ts`/`anomaly.py` so sub-10ms local pod jitter does not trigger `"degraded"`, and strictly scoped `kubectl get events` lines to the target deployment in `kubernetes.py`.
5. **macOS `zsh` Glob Quoting:** Unquoted `rbac.allowedNamespaces[0]=demo` fails in `zsh` (`no matches found`); quoted across setup scripts and documentation.

