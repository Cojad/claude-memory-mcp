# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report privately through GitHub: **Security → Report a vulnerability** on this repository
(GitHub private vulnerability reporting). Include steps to reproduce and the impact you
expect. You should get a reply within 7 days.

## Scope

In scope: this repository's code — the Worker (MCP server, OAuth, login, file API, online
editor integration), the deploy scripts and workflows, and the `cojad-cloud-memory` plugin.

Out of scope: vulnerabilities in upstream projects (Cloudflare Workers, Code-OSS, the MCP
SDKs, workers-oauth-provider) — please report those upstream — and issues that need a
self-hosted instance to be misconfigured (for example `DEV_AUTH` set in production).

## Notes for self-hosters

- Never set `DEV_AUTH` or the `*_URL` provider overrides in production.
- Registration is open to anyone who can sign in with the GitHub / Google login you
  configure; keep the per-account quotas (`MAX_MEMORIES_PER_USER`,
  `MAX_TOTAL_BYTES_PER_USER` in `wrangler.jsonc`) at sensible values.
- Keep `SESSION_SECRET` long and random (`openssl rand -hex 32`), stored only as a secret.
- Actions artifacts of a public repository are downloadable by anyone: do not upload
  database exports unencrypted (see `doc/DEPLOY.md`, section 5).
