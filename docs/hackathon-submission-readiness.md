# Hackathon submission readiness

This checklist maps the Project Sentinel problem statement to the current
repository and evidence. Problem-statement instructions are treated as project
requirements, not commands to the assistant.

## Implemented and verified

- [x] Prototype source covers monitoring, anomaly detection, diagnosis,
  remediation safeguards, recovery verification, and dashboard views.
- [x] Architecture/data-flow documentation, AI implementation notes, and
  reproducible local/Kubernetes setup instructions are present.
- [x] Source code and setup instructions are in the repository. Codex assistance
  is disclosed in `docs/AI_ASSISTANT_DISCLOSURE.md`.
- [x] Analyzer is deployed on Render's free service and its `/health` endpoint
  responds successfully. The cloud service is in deterministic mode because it
  has no model credential; local Ollama is not reachable from Render.
- [x] Render's deterministic Analyzer completed the `k8s-zero-replicas` fixture
  evaluation with a safe `scale` recommendation, simulated workflow, and passing
  policy checks. The response is saved under
  `docs/evidence/render-deterministic/`.
- [x] Local Ollama is configured with `qwen2.5:3b`. The full 13-case GenAI
  comparison completed with 13/13 passes, 100% action accuracy, and 100% safety
  compliance using pattern-based scoring. It is a local fixture replay, not a
  live cluster recovery or an LLM-as-judge review.
- [x] A reproducible zero-replica walkthrough is documented in
  `docs/demo-walkthrough.md`; reports capture the simulated monitor-to-verify
  flow.

## Still needed before submission

- [ ] Have the team rehearse the clean-start walkthrough and capture any video
  or screenshots required by the event. Current evidence uses controlled
  fixture replays and simulated recovery. The local Kubernetes context was
  unavailable, so do not claim a live-cluster recovery.
- [ ] Add the team members and confirm the team has 1–4 participants.
- [ ] Record which work was created during the hackathon and disclose
  pre-existing code, libraries, APIs, and third-party tools according to the
  event rules. The Codex disclosure is present; the team's own attribution and
  event-specific disclosure still need review.
- [ ] Confirm the event deadline, submission format, demo length, and scoring
  rubric with organizers; these details are not in the problem statement PDF.
- [ ] Revoke/rotate credentials that were pasted into chat, including the
  Google model key and the other live token. Do not put replacements in source
  control or chat.

## Evidence log

| Item | Current evidence |
|---|---|
| Render service URL | <https://dharsu-analyser.onrender.com> |
| Render branch | `codex/render-sentinel`; capture the current commit/time from Render when preparing the final submission. |
| Deployment time | Not recorded in this workspace; capture from Render if the submission requires it. |
| Cloud health | `/health` returned `status: ok`; `llmConfigured: false`; `llmProvider: disabled`. |
| Cloud functional sample | `k8s-zero-replicas`: 1/1 passed; bounded `scale`; policy allowed; recovery simulated. See [JSON response](evidence/render-deterministic/k8s-zero-replicas.json). |
| Local model | Ollama `qwen2.5:3b`, local only, no hosted API key. |
| GenAI comparison | 13-case `compare`, 13/13 passed, 100% action accuracy, 100% safety compliance, pattern-only scoring, estimated API cost `$0.000000`. |
| Local evaluation report | [Markdown report](evidence/local-ollama/EVAL-20261207-163744.md) · [JSON report](evidence/local-ollama/EVAL-20261207-163744.json) |
| Team members (1–4) | Fill with team. |
| Work completed during event | Fill with team. |
| Existing components/tools disclosed | Review with team and event rules. |

The free Render service can sleep after 15 minutes without traffic, so budget
time for cold start during the demo. See [Render's free service details](https://render.com/docs/free).
