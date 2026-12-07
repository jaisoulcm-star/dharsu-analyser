# Render deployment check

- Checked: 2026-12-08
- Service: [https://dharsu-analyser.onrender.com](https://dharsu-analyser.onrender.com)
- Render plan: Free
- Branch: `codex/render-sentinel`
- Live commit: `48ad9afb400fd6585b337e93bb06e9bd31a4c6b9`
- Render deployment status: Live; deploy duration shown as 37.8 seconds
- Health check: `GET /health` returned HTTP 200
- Response: `status=ok`, `service=sentinel-analyzer`, `llmConfigured=false`,
  `llmProvider=disabled`, `processMemoryMb=66.18`

The memory figure is one reading from this check, not a peak or load-test
measurement. The Blueprint deploys only the Analyzer. The local Node API and
dashboard are not included, and the health check does not prove live GenAI or
Kubernetes recovery.
