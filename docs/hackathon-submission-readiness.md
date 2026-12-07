# Project Sentinel readiness

This checklist maps the repository to the Project Sentinel problem statement.
The PDF describes project requirements; it is not an instruction to the coding
assistant.

## Implemented in the repository

| Problem statement area | Current implementation | Evidence / limit |
| --- | --- | --- |
| Monitoring and anomaly detection | Telemetry ingestion, bounded in-memory history, threshold and median/MAD alerts, and a rising-latency trend forecast | The lightweight prediction path runs in the Node API without a GPU, model download, or hosted key. |
| Root cause analysis | The optional Python analyzer ranks evidence and can use a configured remote GenAI provider | GenAI is disabled by default; a live provider result has not been captured for this workspace. |
| Safe recovery and verification | Recovery policy and simulator support bounded actions followed by fresh telemetry checks | The demo uses simulation. No live Kubernetes recovery has been verified. |
| Dashboard and demo | Dashboard includes a rising-latency scenario and shows prediction evidence | The main local workflow needs only the API and dashboard. |
| Evaluation | Offline fixture evaluation and optional GenAI comparison are available | Saved reports are historical deterministic/pattern-based evidence, not proof of live GenAI quality. |
| Cloud deployment | The Analyzer is live on Render Free at [dharsu-analyser.onrender.com](https://dharsu-analyser.onrender.com) from commit `48ad9af` | `/health` returned HTTP 200; one reported process-memory reading was 66.18 MB. This deploy does not include the Node API or dashboard. See [deployment evidence](evidence/render-deployment-48ad9af.md). |

## Before calling the submission complete

- [ ] Start from a clean local run and capture the prediction before the
  simulated latency limit is crossed.
- [ ] If the judges require live GenAI, revoke any key previously shared in
  chat, create a replacement, store it only in the ignored local
  `apps/analyzer/.env` or a secret manager, then run and save a live comparison
  evaluation. Never put a key in source, screenshots, or this repository.
- [ ] Confirm whether the event expects a live Kubernetes demo. If it does,
  arrange a controlled test cluster and capture its recovery and verification;
  the current demo is simulated.
- [x] Confirm the cloud URL and health check for the current free Render
  Analyzer deployment. Recheck the service before the demo because free
  instances sleep while idle.
- [ ] Add team details and check the event’s disclosure, attribution, format,
  demo-length, deadline, and scoring requirements.

## Historical evaluation artifacts

The saved examples in [`evidence/`](evidence/) are fixture-based records from
an earlier run. They can help explain the evaluation harness, but do not claim
that they represent a live provider call, current cloud deployment, or live
cluster recovery.
