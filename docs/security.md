# Security model

Access is enforced by containers, network rules and credentials, never by prompts alone. Assume every agent can be prompt-injected by page content, emails or tickets. An injected agent must still be unable to reach anything outside its role.

What is in place today (M1):

- **No secrets in config.** Secrets come from the environment through `${NAME}` references, and literal secrets are refused. The logger masks every loaded secret value and common token patterns before writing.
- **Production guard.** Basset refuses to start against `production_hosts` unless `allow_production: true` is set.
- **Kill switch and audit.** `basset kill` stops all work. Board transitions, setting changes and daemon lifecycle events go to `audit_log`, which the database refuses to update or delete.
- **Public repo hygiene.** CI runs gitleaks and a denylist grep for company names and internal domains. The list lives only in the `DENYLIST_PATTERNS` secret.

Arriving with M2 and later:

- per-role Docker sandboxes (non-root, read-only root filesystem, `--cap-drop=ALL`, egress proxy allowlists)
- role-scoped MCP tokens
- short-lived code-host tokens limited to `basset/*` branches
- data-tagged untrusted content

Report vulnerabilities as described in `SECURITY.md`.
