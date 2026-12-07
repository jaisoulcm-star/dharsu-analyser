# Hackathon submission readiness

This checklist is based on the Project Sentinel problem statement. It separates
what is present in the repository from proof that must come from a live demo or
the team.

## Present in the repository

- [x] Working prototype source for telemetry, detection, diagnosis, remediation
  safeguards, recovery verification, and dashboard views.
- [x] Architecture and operational data-flow documentation.
- [x] AI implementation and deterministic evaluation documentation.
- [x] Reproducible local and Kubernetes demo instructions.
- [x] Source code and setup instructions.
- [x] Disclosure that Codex assisted development (`docs/AI_ASSISTANT_DISCLOSURE.md`).
- [x] Render free-tier Analyzer Blueprint (`render.yaml`) and deployment guide.

## Must be completed and captured before submission

- [ ] Deploy the Analyzer Blueprint to Render and save the service URL, deploy
  commit/time, and successful `/health` response. Configuration files alone do
  not prove cloud deployment.
- [ ] Configure the model credential in the Render dashboard and run an actual
  `genai` diagnosis/evaluation. Save a redacted report that identifies the model,
  mode, sample cases, output quality checks, and any fallback. The existing
  deterministic `13/13` report is a replay result, not a live LLM evaluation.
- [ ] Rehearse the demo from a clean start and show detection, evidence-based
  diagnosis, a guarded recovery decision, verification, and the incident record.
- [ ] Fill in team member names and confirm the team size is 1–4.
- [ ] Record which work was produced during the hackathon and disclose any
  pre-existing code, libraries, APIs, and tools according to event rules.
- [ ] Confirm the event-specific deadline, submission format, demo length, and
  scoring rubric with the organizers; these details are not in the problem
  statement PDF.

## Evidence log template

| Item | Value |
|---|---|
| Render service URL | Fill after deployment |
| Deployment commit and time | Fill after deployment |
| Health check result | Fill after deployment |
| LLM provider/model | Fill after live run |
| GenAI evaluation mode and cases | Fill after live run |
| Team members (1–4) | Fill with team |
| Work completed during event | Fill with team |
| Existing components/tools disclosed | Fill with team |

The free Render service may sleep after 15 minutes without traffic and cold-start
on the next request. Budget time for that wake-up in the demo. Free-tier limits
are described in [Render's documentation](https://render.com/docs/free).
