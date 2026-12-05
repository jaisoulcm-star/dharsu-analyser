# Security policy

## Supported versions

Security fixes are applied to the current `main` branch.

## Reporting a vulnerability

Please do **not** open a public GitHub issue for a vulnerability involving credentials, access control, Kubernetes remediation, arbitrary command execution, or data exposure.

Instead, contact the repository maintainer privately through the security contact listed in the GitHub repository. Include:

- a clear description of the issue;
- affected version/commit and deployment mode;
- reproduction steps or proof of concept;
- potential impact; and
- any suggested mitigation.

We will acknowledge reports, investigate privately, and coordinate a fix before public disclosure.

## Deployment hardening

- Start in simulation or approval-required mode.
- Use namespace-scoped RBAC. Never grant Sentinel `cluster-admin`.
- Put Postgres, SigNoz, Slack, SMTP, and registry credentials in a secret manager or Kubernetes Secret.
- Configure `SENTINEL_AUTH_REQUIRED=true` alongside `SENTINEL_USERS` (`username:scrypt$salt$hash:role`), a persistent `SENTINEL_SESSION_SECRET`, and scoped `SENTINEL_API_KEYS` / `SENTINEL_ANALYZER_API_KEY` for API-to-Analyzer traffic.
- Keep `SENTINEL_APPROVAL_TTL_MINUTES` bounded (default `15`) so stale remediation approvals expire safely.
- Restrict dashboard authentication, CORS (`SENTINEL_CORS_ORIGINS`), and API access to trusted users/origins; login endpoints enforce timing-safe secret verification, `HttpOnly; SameSite=Lax` signed session cookies, and brute-force lockouts (`429`).
- Review persisted `sentinel_audit_logs` hash chains (`/api/audit/verify`), remediation reports, and Kubernetes audit logs.
- Run workloads non-root (`runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile.type: RuntimeDefault`, and `readOnlyRootFilesystem: true` for ride services).
- Enable autonomous remediation only for explicitly allowlisted, reversible actions in a non-production namespace first.
