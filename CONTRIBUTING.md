# Contributing to Sentinel AI

Thanks for helping improve Sentinel AI. This repository is an SRE control plane, so correctness, safety, and reproducibility matter as much as new features.

## Before you begin

1. Search existing issues and pull requests.
2. Open an issue before starting a large design change.
3. Never commit `.env` files, API keys, webhook URLs, tokens, or customer telemetry.
4. Keep real Kubernetes actions constrained to the demo/test namespace during development.

## Development setup

Follow the [local setup in the README](README.md#quick-start-local-development), then run:

```powershell
corepack pnpm typecheck
corepack pnpm test
cd apps/analyzer
uv run python -m compileall src
```

For dashboard changes, also run:

```powershell
corepack pnpm --filter @sentinel/dashboard build
```

## Pull request expectations

- Keep each pull request focused.
- Explain the user impact, safety impact, and how you tested it.
- Add or update tests for behavior changes.
- Update the README or relevant runbook when changing setup, Helm values, API contracts, or remediation policy behavior.
- Do not loosen RBAC, namespace allowlists, or action validation without an explicit security review.
- Include screenshots for dashboard changes and safe reproduction steps for self-healing changes.

## Style

- TypeScript: use strict types and avoid hiding errors with `any`.
- Python: keep workflow stages explicit and make failure states visible.
- Kubernetes: use least-privilege RBAC and namespace-scoped resources.
- Documentation: provide copy/pasteable commands for PowerShell and state whether a command changes cluster state.

## Testing a remediation change

Use the ride demo, not a production cluster:

```powershell
$env:RIDE_API_URL = 'http://localhost:30081'
$env:CONCURRENCY = '2'
$env:DURATION_SECONDS = '120'
$env:REQUEST_INTERVAL_MS = '350'
node scripts/ride-load-test.mjs
```

In a second terminal, scale only the demo driver service to zero:

```powershell
kubectl scale deployment driver-service -n demo --replicas=0
```

Verify that Sentinel restores the deployment, waits for a healthy rollout, and records the resulting report. Do not test live remediation against a cluster or namespace you do not own.

## Code of conduct

Be respectful, constructive, and security-conscious. Harassment, abuse, discriminatory conduct, and knowingly unsafe contributions are not acceptable.
