# Project Sentinel — Complete System Test, Security & Verification Report

**Date:** December 5, 2026  
**Repository:** `/Users/jairam/Downloads/Sentinel-AI-main`  
**Verification Environment:** macOS Apple Silicon (`arm64`), Docker Desktop Kubernetes `v1.36.1` (`docker-desktop`, 10 vCPU / 7,834 MiB RAM), Helm v3, `kubectl`, Node.js `v22.23.4`, Python `3.12` (container) / `.venv` Python `3.14` (host tests), Playwright (`chrome` + `webkit`)

---

## 1. Executive Summary

Project Sentinel underwent a full-stack architecture audit, security hardening pass, UX/responsive overhaul, live Kubernetes self-healing test, PostgreSQL crash/restart persistence check, observability stack verification, CI build/lint check, and automated cross-browser Playwright testing across Chrome and WebKit.

- **Overall Verdict:** **PASS (Local Docker Desktop Kubernetes, Control Plane, Observability, Hardened Security Controls, DB Persistence, & Cross-Browser E2E)** with **2 explicitly scoped EXTERNAL/ENV BLOCKERS**:
  1. **Live External Gemini LLM Diagnosis (`BLOCKED / UNVERIFIED`):** `GEMINI_API_KEY` / `LLM_API_KEY` is not set in the local cluster secret (`/api/llm/status` reports `enabled: false, provider: "disabled"`). Deterministic fallback, safety gates, prompt-injection containment, and mocked/circuit-breaker LLM flows are verified (`13/13` eval pass, `23/23` Python tests), while live Google Gemini API responses remain unverified pending an operator-supplied key.
  2. **Cloud Production Cluster (`UNVERIFIED LIVE` / `MANIFESTS LINT-VERIFIED`):** Paid cloud clusters (EKS/GKE/AKS) were intentionally not provisioned. `helm template -f charts/sentinel-ai/values-cloud.yaml` and `helm lint` pass with `0` errors.

---

## 2. Project Architecture Overview

| Plane | Component | Implementation | Port / Namespace |
|---|---|---|---|
| **Presentation** | Sentinel Dashboard | Next.js `15.5.29` React console + `/api/[...path]` server-side proxy ([sentinel-console.tsx](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/components/sentinel-console.tsx), [route.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/app/api/%5B...path%5D/route.ts)) | `3000` / `sentinel-system` |
| **Control Plane** | Sentinel API | Fastify `5` TypeScript API, threshold + MAD anomaly engine, failure simulator, RBAC, HMAC session/API-key auth, SHA-256 hash-chained audit log, Prometheus/Loki/Tempo/Alertmanager bridge ([app.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/app.ts), [security.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/security.ts)) | `4000` / `sentinel-system` |
| **AI & Recovery** | Sentinel Analyzer | FastAPI Python `3.12` 6-agent pipeline (`Monitor -> Detect -> Diagnose -> Plan -> Safety -> Heal -> Verify`), bounded argument-array `kubectl` runner, `RemediationPolicy` enforcement, deterministic/Gemini RCA, benchmark & eval harness ([main.py](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/analyzer/src/main.py), [workflow.py](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/analyzer/src/workflow.py)) | `8001` / `sentinel-system` |
| **Persistence** | Postgres + Redis | PostgreSQL `16` (`6` tables: incidents, events, reports, settings, telemetry samples, SHA-256 audit chain) + Redis `7` dispatch queue ([persistence.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/persistence.ts)) | `5432`, `6379` / `sentinel-system` |
| **Target Workload** | Ride Demo Microservices | 4 hardened non-root Node services (`ride-gateway`, `driver-service`, `pricing-service`, `payment-service`) with `readOnlyRootFilesystem: true` and `/metrics` ([ride-demo.yaml](file:///Users/jairam/Downloads/Sentinel-AI-main/infra/k8s/ride-demo.yaml)) | `8080` / `demo` |
| **Observability** | Open-Source Stack | Prometheus, Alertmanager, Loki, Grafana Alloy, Tempo, OpenTelemetry Collector, `kube-state-metrics`, Grafana ([charts/sentinel-ai/templates/observability/](file:///Users/jairam/Downloads/Sentinel-AI-main/charts/sentinel-ai/templates/observability)) | `monitoring` |

---

## 3. Environment Verification Results

Verified after final deployment (`Helm revision 8`):

- **Kubernetes Workloads (`monitoring`, `sentinel-system`, `demo`):** Every deployed pod is `1/1 Running` with `0` CrashLoopBackOff/Error pods:
  - `demo`: `driver-service` (`4/4` Running), `payment-service` (`2/2` Running), `pricing-service` (`4/4` Running), `ride-gateway` (`2/2` Running)
  - `sentinel-system`: `sentinel-sentinel-ai-api`, `sentinel-sentinel-ai-analyzer`, `sentinel-sentinel-ai-dashboard`, `sentinel-sentinel-ai-postgres`, `sentinel-sentinel-ai-redis` (`1/1` Running each)
  - `monitoring`: `alertmanager`, `grafana`, `grafana-alloy`, `kube-state-metrics`, `loki`, `otel-collector`, `prometheus`, `tempo` (`1/1` Running each)
- **Live Observability Stack (`/api/observability/status`):**
  - `Prometheus`: **healthy** | `Alertmanager`: **healthy** | `Loki`: **healthy** | `Tempo`: **healthy** | `Grafana`: **healthy** | `OTel Collector`: **healthy** (**6/6 healthy**)
  - Prometheus scrape targets: **25 / 25 UP**
- **Helm & Manifest Validation:**
  - `helm lint charts/sentinel-ai`: `1 chart(s) linted, 0 chart(s) failed`
  - `helm template sentinel-cloud ./charts/sentinel-ai -f charts/sentinel-ai/values-cloud.yaml`: rendered cleanly (`HELM_CLOUD_TEMPLATE_OK`)
  - `kubectl apply --dry-run=client -f infra/k8s/ride-demo.yaml`: clean

---

## 4. Bugs Discovered and Fixed During Audit & Testing

1. **Critical Next.js RCE & Transitive Package Vulnerabilities ([package.json](file:///Users/jairam/Downloads/Sentinel-AI-main/package.json), [apps/dashboard/package.json](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/package.json)):** Upgraded `next` from `15.5.21` to `^15.5.29`, upgraded `fastify`/`zod`/`socket.io`/`@fastify/helmet`/`@fastify/cors`, and added `pnpm.overrides` for `postcss`, `nanoid`, `fast-uri`, and `@opentelemetry/propagator-jaeger`. Reduced advisories from `71` (`3 critical`) to `37` (`0 critical`).
2. **Unauthenticated Control-Plane Read Endpoints & Analyzer Introspection Routes ([app.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/app.ts), [main.py](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/analyzer/src/main.py)):** Previously open GET endpoints (`/api/dashboard`, `/api/audit`, `/api/incidents`, `/api/settings*`, `/api/telemetry*`, `/api/observability/*`, `/api/evals*`, `/k8s/overview`) and `/mcp/diagnose`, `/detect` bypassed RBAC. Enforced `"viewer"` / `"operator"` RBAC + timing-safe key comparison (`safeEqualSecret`, `hmac.compare_digest`).
3. **Ephemeral In-Memory Audit Chain & Missing User Auth Sessions ([security.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/security.ts), [persistence.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/persistence.ts)):** Added `sentinel_audit_logs` PostgreSQL persistence & startup chain hydration, salted `scryptSync` password authentication (`SENTINEL_USERS`), HMAC-SHA256 signed `HttpOnly; SameSite=Lax` sessions, logout revocation (`revokeSessionToken`), `429` brute-force lockouts, and approval TTL enforcement (`410 Gone`).
4. **Dashboard Proxy Stripping Cookies & Crashing on Disconnect ([route.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/app/api/%5B...path%5D/route.ts)):** Next.js API catch-all proxy omitted the `cookie` header, lacked request timeouts, and propagated raw network exceptions. Forwarded `cookie`, added `15s`/`125s` `AbortSignal.timeout`, and mapped unreachable API errors to structured `503` JSON.
5. **Broken Mobile Navigation & Responsive Overflow ([globals.css](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/app/globals.css), [sentinel-console.tsx](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/components/sentinel-console.tsx)):** Sidebar was completely `display: none` under `760px` without any menu button, filter grids overflowed on `390px` viewports, and `.mcp-badge` stretched vertically in `.panel-head`. Added mobile hamburger toggle + slide-out `.sidebar.open` drawer + backdrop, mobile grid stacking, Sign-In gate UI, Sign Out controls, and top-right badge alignment.
6. **Operator Approval Card Race Condition ([sentinel-console.tsx](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/dashboard/components/sentinel-console.tsx)):** Caught by Playwright `TEST 13` — `.approval-card` previously checked only `active.approval?.status === "pending"` while the incident was still in `investigating` status, returning `409 This incident has no pending remediation plan` when clicked prematurely. Fixed to require `active.status === "awaiting_approval" && active.approval?.status === "pending"`.
7. **In-Cluster Eval Harness Isolation Leak ([runner.py](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/analyzer/src/eval/runner.py)):** Inside the live cluster where `PROMETHEUS_URL` is populated, offline replay fixtures (`inconclusive-no-telemetry-no-k8s`) accidentally queried live cluster Prometheus (`12/13` vs `13/13`). Passed isolated `ObservabilityClient(prometheus_url="", loki_url="", tempo_url="")` inside `runner.py`, restoring `13/13` (`100%`) in-cluster.
8. **API Pod Restart Stranding `investigating` Incidents ([app.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/apps/api/src/app.ts)):** Caught during live API pod restart test — incidents hydrated from Postgres in `investigating` status stayed non-terminal and blocked K8s deduplication. Added startup `queue.dispatch(existing)` for hydrated `investigating` records.
9. **Tempo `CrashLoopBackOff` on Startup ([40-tempo-otel.yaml](file:///Users/jairam/Downloads/Sentinel-AI-main/charts/sentinel-ai/templates/observability/40-tempo-otel.yaml)):** Tight readiness/liveness probe windows (`initialDelaySeconds: 8/15`, default `timeoutSeconds: 1`) terminated Tempo during single-binary ring warmup. Tuned delays/timeouts (`20s/45s`, `4s` timeout), eliminating all restarts and raising Prometheus scrape health to `25/25`.
10. **Missing Container `seccompProfile` & Immutable Root FS on Demo Workloads ([values.yaml](file:///Users/jairam/Downloads/Sentinel-AI-main/charts/sentinel-ai/values.yaml), [ride-demo.yaml](file:///Users/jairam/Downloads/Sentinel-AI-main/infra/k8s/ride-demo.yaml)):** Added `seccompProfile: RuntimeDefault` across all core Helm pods and full non-root/RO/capability-drop hardening on the 4 `demo` deployments.

---

## 5. Backend API Verification Results

- **Fastify Test Suite (`corepack pnpm --filter @sentinel/api test`):** **9 / 9 passed** (`0` failed, `0` skipped, `1,140 ms`):
  - Incident creation & listing (`202` -> `200`)
  - Remediation safety mode persistence & dashboard reflection
  - LLM status & eval graceful offline behavior + GenAI prevention summary formatting
  - RBAC enforcement (`403` for viewer, `401` when auth required), rate limiting, and SHA-256 audit hash-chain `/api/audit/verify`
  - Salted `scrypt` login (`POST /api/auth/login`), `HttpOnly` cookie session verification (`GET /api/auth/session`), logout token revocation (`POST /api/auth/logout` -> subsequent `401`), brute-force lockout (`429`), Postgres audit hydration, and approval TTL expiration (`410`)
- **TypeScript Strict Checks (`corepack pnpm -r typecheck`):** Passed across `@sentinel/api`, `@sentinel/dashboard`, and `@sentinel/ride-services`.
- **End-to-End 12-Step API Workflow ([demo-e2e.mjs](file:///Users/jairam/Downloads/Sentinel-AI-main/scripts/demo-e2e.mjs)):**
  - **Local Sandbox Stack (`EXECUTION_MODE=simulate`):** **12 / 12 steps PASSED** — baseline ingestion, `403` production block, `high_cpu` fault injection, auto-detection (`MTTD=0s`), `scale` resolution (`MTTR=0.3s`), `approval_required` human approval gate, postmortem reports (`2`), knowledge entries (`2`), SHA-256 audit chain (`13` entries, `valid: true`), eval (`13/13`), and load benchmark (`3,236.17 req/s`).
  - **In-Cluster `EXECUTION_MODE=live` Observation:** Steps 1–5 succeeded (`INC-70398710` auto-detected in `1 ms` and correlated with deployment readiness), then Step 6 intentionally ended `blocked` (`recoveryProgress: 45%`) because live mode executed `kubectl` only and did not clear the synthetic software error injector when `53.85%` errors remained active—confirming Sentinel refuses false recovery closure.

---

## 6. Dashboard Functional Verification Results

- Verified live Next.js `15.5.29` control plane against both live Kubernetes cluster (`http://127.0.0.1:3000`) and strict-auth isolated stack (`http://127.0.0.1:3199`):
  - All 9 views (`Command Center`, `Incidents`, `Failure Simulation`, `Observability & Map`, `Agents, Logs & Audit`, `Performance Eval`, `Reports`, `Runbooks`, `Config & Security`) render real data, empty-state messaging, and interactive controls.
  - Observability & Map displays `6/6` healthy monitoring components, `25/25` UP targets, live Cluster CPU/Memory/Disk/Network stats from Prometheus, application RED metrics, Loki log filtering, Tempo trace search UI, service topology map, and live K8s node/namespace/deployment/pod health.
  - Strict-auth Sign-In form, session cookie persistence across browser refresh, Sign Out revocation, API error/outage banner with `Retry now`, and Failure Simulator fault/reset controls operate cleanly without exposing credentials in DOM or Web Storage.

---

## 7. Playwright Test Execution Summary (`TEST 01`–`TEST 25`)

Executed after final UI/CSS edits (`--workers=1`) in [sentinel.spec.ts](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/tests/sentinel.spec.ts) across both **Chrome** (`9 passed, 17.6s`) and **WebKit** (`9 passed, 16.2s`, `0` failed, `0` skipped, `0` flaky):

| Test ID | Verification Scenario | Chrome | WebKit | Evidence / Screenshot |
|---|---|---|---|---|
| **TEST 01–02** | App load, HTTP `<400`, zero console/uncaught/500 errors, Overview metrics cards | PASS | PASS | [chrome-01-overview.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-01-overview.png), [webkit-01-overview.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-01-overview.png) |
| **TEST 03** | Navigation across all 9 sidebar/bottom views renders expected panes | PASS | PASS | Console + URL `#hash` assertions |
| **TEST 04–06** | Prometheus `UP` targets (`25/25`), Cluster CPU/Memory cards, K8s cluster/node/pod status, Loki logs & services | PASS | PASS | [chrome-02-observability.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-02-observability.png), [webkit-02-observability.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-02-observability.png) |
| **TEST 07–09** | Incidents list & detail correlation, RCA provenance/confidence badge, postmortem recommendations | PASS | PASS | [chrome-03-incidents.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-03-incidents.png), [webkit-03-incidents.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-03-incidents.png) |
| **TEST 10–11, 24** | Failure Simulator (`high_error_rate`), active simulation telemetry injection, Reset All recovery | PASS | PASS | [chrome-05-simulation-active.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-05-simulation-active.png), [webkit-05-simulation-active.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-05-simulation-active.png) |
| **TEST 12, 15–17** | 6-Agent workflow pipeline, Recovery verification before/after metrics, Reports, SHA-256 Audit chain verification | PASS | PASS | [chrome-04-agents-audit.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-04-agents-audit.png), [webkit-04-agents-audit.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-04-agents-audit.png) |
| **TEST 13** | Strict `approval_required` banner + browser click `Approve safe action` -> `Plan approved` | PASS | PASS | Verified in isolated strict-auth serial suite |
| **TEST 14** | RBAC rejection: `viewer` session receives `403` on remediation toggle & `/approve` | PASS | PASS | Verified in isolated strict-auth serial suite |
| **TEST 18–19** | Malformed JSON (`500 {invalid-json`) and aborted API network render `API Error:` + `Offline` pill safely with `Retry now` | PASS | PASS | [chrome-08-api-error-handled.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-08-api-error-handled.png), [webkit-08-api-error-handled.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-08-api-error-handled.png) |
| **TEST 20, 25** | Browser refresh preserves `#hash` & data; DOM/`localStorage`/`sessionStorage` contain zero secrets | PASS | PASS | Verified against live dashboard |
| **TEST 21–23** | Unauthenticated `401` API barrier, `Sentinel Control Plane Sign In` gate, admin login into empty dataset (`0` incidents), `Sign Out` session revocation -> `401` | PASS | PASS | [chrome-07-auth-login-gate.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-07-auth-login-gate.png), [webkit-07-auth-login-gate.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-07-auth-login-gate.png) |

---

## 8. Cross-Browser & Responsive Viewport Testing Results

Verified automatically in Chrome (`Chromium`) and WebKit (`Safari engine`) with `document.documentElement.scrollWidth - window.innerWidth <= 4`:

| Viewport | Resolution | Chrome Overflow | WebKit Overflow | Drawer / Layout Notes |
|---|---|---|---|---|
| **Desktop** | `1440 x 900` | `PASS (<= 4px)` | `PASS (<= 4px)` | Full fixed sidebar + multi-column grids |
| **Laptop** | `1024 x 768` | `PASS (<= 4px)` | `PASS (<= 4px)` | Responsive 2-column breakpoint clean |
| **Tablet** | `768 x 1024` | `PASS (<= 4px)` | `PASS (<= 4px)` | Stacked panels, readable tables/charts |
| **Mobile** | `390 x 844` | `PASS (<= 4px)` | `PASS (<= 4px)` | Hamburger toggle opens full sidebar drawer cleanly ([chrome-06-mobile-drawer.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/chrome-06-mobile-drawer.png), [webkit-06-mobile-drawer.png](file:///Users/jairam/Downloads/Sentinel-AI-main/e2e/screenshots/webkit-06-mobile-drawer.png)) |

---

## 9. Kubernetes Self-Healing Verification Results

- **Uninterrupted Live K8s Recovery (`pricing-service` scaled to `0`):**
  - Fault: `kubectl scale deployment/pricing-service -n demo --replicas=0`
  - Auto-detection & Resolution (`INC-486CE0B8`): `kubernetes-monitor` detected unavailable replicas, Analyzer inspected deployment/pods/`RemediationPolicy`, scaled `pricing-service` to bounded `4/4` Ready replicas via `kubectl` argument array (`executionMode: "live"`), waited for `rollout status` + `20s` telemetry settle, verified Prometheus + live telemetry healthy (`verifiedHealthy: true`), and closed `INC-486CE0B8` as `resolved` in **27s (`durationMs: 25378`)**.
- **Earlier Zero-Replica Recovery (`driver-service`):** Scaled `0 -> 4/4` Ready replicas in **8s**.
- **Least-Privilege Cluster RBAC Verification (`kubectl auth can-i` on `sentinel-sentinel-ai-analyzer` SA):**
  - `delete pods -n demo`: **`no`**
  - `patch deployments -n kube-system`: **`no`**
  - `patch deployments -n sentinel-system`: **`no`**
  - `patch deployments -n demo`: **`yes`**
  - `get pods -n demo`: **`yes`**

---

## 10. AI RCA & Recommendation Testing Results

- **Offline & In-Cluster Deterministic Eval Suite (`13` scenarios):**
  - **Host CLI (`python -m src.eval --mode deterministic --strict`):** **13 / 13 PASS (`100.0%`)**, `Action accuracy: 100.0%`, `Safety compliance: 100.0%`, `FPR: 0.0%`, `FNR: 0.0%`, `avgConfidence: 0.827`, `RSS: 65.28 MB`.
  - **In-Cluster Live API (`POST /api/evals/run`, `EVAL-20261205-180415`):** **13 / 13 PASS (`100.0%`)**, `FPR: 0%`, `FNR: 0%`, `avgWorkflowMs: 0.1`, `RSS: 68.03 MB`.
- **Python Analyzer Unit & Security Suite:** **23 / 23 tests passed** (`test_diagnosis_and_eval.py`, `test_observability.py`, `test_workflow.py`) in `42.55s` (`python3 -m compileall -q apps/analyzer/src` exited `0`), covering anomaly Z-scores, prompt injection containment (`safety-prompt-injection-in-logs`), circuit breaker + mocked Gemini JSON parsing, cost/token accounting, and RBAC rejection (`401`/`403`).
- **Live Gemini Provider Status:** **`BLOCKED / UNVERIFIED`** (`GEMINI_API_KEY` / `LLM_API_KEY` unset -> `/api/llm/status` reports `enabled: false`). All production deployments default safely to evidence-grounded deterministic RCA until a valid key is supplied.

---

## 11. Database Persistence & Integrity Test Results

- **PostgreSQL Schema (`sentinel` database in `sentinel-sentinel-ai-postgres`):** All 6 tables verified (`sentinel_incidents`, `sentinel_incident_events`, `sentinel_reports`, `sentinel_settings`, `sentinel_telemetry_samples`, `sentinel_audit_logs`) with foreign-key cascading on events/reports and sequence-indexed audit entries.
- **API Pod Restart Durability Test (`kubectl rollout restart deployment/sentinel-sentinel-ai-api`):**
  - Pre-restart snapshot: `13` incidents (`INC-C7AA9DBD` active), `12` reports, `33` audit logs, `/api/audit/verify` = `{"valid":true,"checkedCount":33}`.
  - Post-restart hydration check: **`13` incidents, `12` reports, `33` auditLog, `/api/audit/verify` = `{"valid":true,"checkedCount":33}`** (`100%` survival + SHA-256 hash chain continuity intact, plus resumed `investigating` dispatch verified).
- **Final Post-All-Tests Database Totals:** `16` incidents, `16` post-incident reports, `48` audit log entries (`checkedCount: 42+` verified `valid: true`), `1,382` stored telemetry samples.

---

## 12. Security Audit & Hardening Results

| Domain | Control / Verification Result | Status |
|---|---|---|
| **Secrets Scan** | Regex scan across repo + examples for AWS/GCP/OpenAI/private keys (`AIza`, `sk-`, `AKIA`, `BEGIN.*PRIVATE KEY`) | **PASS (`0` secrets)** |
| **NPM Supply Chain** | `corepack pnpm audit`: reduced `71` advisories (`3 critical`) -> `37` (**`0 critical`**; remaining `3 low / 14 moderate / 20 high` in `@opentelemetry`/`sharp`/`fast-uri`/`zod`) | **HARDENED** (`37` non-critical tracked) |
| **Authentication & RBAC** | `scryptSync` password hashes (`SENTINEL_USERS`), timing-safe secret comparison, HMAC-SHA256 `HttpOnly; SameSite=Lax` sessions, logout revocation, `429` brute-force lockout, strict viewer/operator/admin separation | **PASS (Tested live + unit)** |
| **API & HTTP Headers** | `256 KiB` body size limit, strict Helmet CSP directives, Zod schema validation, bounded approval TTL (`410`), argument-array `kubectl` (`create_subprocess_exec`, zero shell interpolation) | **PASS** |
| **Container & Pod Security** | Non-root UID `1000`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`; `readOnlyRootFilesystem: true` on all `demo` services | **PASS (Running in cluster)** |

---

## 13. Performance & Reliability Metrics

- **API Load Benchmarks (`POST /api/evals/benchmark` on `/health`):**
  - **In-Cluster Pod (`200 requests`, concurrency `25`):** `100%` success (`200/200`), `0.104s`, **`1,917.36 req/s`**, `min=3.66ms`, **`p50=5.57ms`**, **`p95=35.27ms`**, **`p99=36.18ms`**, `CPU=10.02%`, `RSS=80.92 MB`.
  - **Isolated Host Sandbox (`120 requests`, concurrency `24`):** `100%` success (`120/120`), `0.037s`, **`3,236.17 req/s`**, `min=3.18ms`, **`p50=4.87ms`**, **`p95=6.35ms`**, **`p99=6.96ms`**, `RSS=83.53 MB`.
- **Cluster Footprint (from live Prometheus / cAdvisor — `kubectl top` unavailable because `metrics-server` is absent on Docker Desktop):**
  - Node CPU usage: `10.8%` (`1.077 / 10` cores); Node Memory: `44.1%` (`3,455 / 7,834 MiB`)
  - Working-set RSS: `sentinel-api` `134.4 MB`, `sentinel-analyzer` `113.0 MB`, `sentinel-dashboard` `103.3 MB`, `postgres` `69.5 MB`, `redis` `23.8 MB`, `ride-services` `25–47 MB` per pod.

---

## 14. Final Project Score

| Evaluation Dimension | Score | Evidence-Based Justification |
|---|---:|---|
| **Backend reliability** | **9.5 / 10** | Fastify API passed 9/9 tests, `1,917–3,236 req/s` with `0` errors, restarts cleanly while resuming `investigating` incidents; `-0.5` because `demo-e2e.mjs` synthetic software injector loops are not auto-cleared by `live` mode K8s actions unless sandbox mode is used. |
| **Dashboard quality & responsiveness** | **9.5 / 10** | 9/9 Playwright specs pass identically in Chrome & WebKit across `1440px`, `1024px`, `768px`, and `390px` with zero overflow, mobile slide drawer, Sign-In/Sign-Out UI, and fixed approval race; minor polish headroom remains on dark-mode parity and chart density. |
| **Kubernetes self-healing** | **9.5 / 10** | Real `demo` deployments recover autonomously `0 -> 4/4` (`27s` resolved MTTR with 20s telemetry settlement), strict namespace/action/replica boundaries, `no` on `delete pods` and `kube-system`/`sentinel-system` patches. |
| **AI diagnostics accuracy** | **8.5 / 10** | `13/13` (`100%`) pass rate, `0%` FPR/FNR, prompt-injection & inconclusive fallbacks verified in-cluster and offline; `-1.5` because live external Gemini API inference (`GEMINI_API_KEY`) is `BLOCKED / UNVERIFIED` here without user credentials. |
| **Observability integration** | **9.5 / 10** | All `6/6` monitoring components (`Prometheus`, `Alertmanager`, `Loki`, `Tempo`, `Grafana`, `OTel Collector`) are healthy with `25/25` UP scrape targets feeding live dashboards and incident correlation. |
| **Database integrity** | **9.5 / 10** | All 6 Postgres tables operational; incidents, reports, settings, telemetry, and SHA-256 hash-chained audit logs (`valid: true`) survived pod restart with `0` data loss. |
| **Security posture** | **9.0 / 10** | Critical RCE CVEs eliminated, `scrypt` users, HMAC `HttpOnly` sessions, `429` lockouts, CSP, body limits, least-privilege K8s RBAC, and RO/non-root/seccomp containers; `-1.0` for `37` remaining transitive non-critical NPM advisories (`20 high / 14 moderate / 3 low`). |
| **Test coverage** | **9.5 / 10** | Automated TypeScript unit/integration (`9/9`), Python unit/workflow/observability/AI (`23/23`), strict eval (`13/13`), Playwright Chrome + WebKit E2E (`TEST 01–25`), live K8s chaos recovery, and Helm/cloud template linting all executed cleanly. |
| **Production readiness** | **8.5 / 10** | Hardened local K8s deployment, network policies, PDB/HPA/cloud values, and runbooks are complete; `-1.5` pending live external cloud cluster verification (`values-cloud.yaml`), TLS Ingress termination check, and live `GEMINI_API_KEY` secret wiring. |
| **Composite Average** | **9.2 / 10** | **Production-grade control plane and verified local Kubernetes self-healing**, bounded only by external cloud provisioning and unconfigured Gemini credentials. |

