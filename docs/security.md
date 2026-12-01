# Security model

Access is enforced by containers, network rules and credentials, never by prompts alone. Assume every agent can be prompt-injected by page content, emails or tickets. An injected agent must still be unable to reach anything outside its role.

What is in place today (M7):

- **No secrets in config.** Secrets come from the environment through `${NAME}` references, and literal secrets are refused. The logger masks every loaded secret value and common token patterns before writing.
- **Production guard.** Basset refuses to start against `production_hosts` unless `allow_production: true` is set.
- **Kill switch and audit.** `basset kill` stops all work. Board transitions, setting changes and daemon lifecycle events go to `audit_log`, which the database refuses to update or delete.
- **Public repo hygiene.** CI runs gitleaks and a denylist grep for company names and internal domains. The list lives only in the `DENYLIST_PATTERNS` secret.

- **Per-role Docker sandboxes.**
  - Containers run as uid 10001 with a read-only root filesystem and only a writable workdir and `/tmp`. They get `--cap-drop=ALL`, `no-new-privileges`, no Docker socket, CPU and memory limits from `sandbox:`, and are removed when the job ends.
  - Each role has an `--internal` network whose only way out is an allowlisting egress proxy.
  - CI proves that a curl from inside a container cannot reach a non-allowed host, either through the proxy or directly.
  - Containers receive only the role's credentials, as environment variables. The values go through the docker CLI's environment, never its command line.
- **Role-scoped MCP tokens.**
  - Each run gets an HMAC-signed token naming its role, job and run, with an expiry.
  - A tool outside the role's list returns `forbidden`.
  - Every MCP call (allowed, forbidden, refused, invalid) is written to `audit_log`. Arguments are validated before any backend runs.
- **Plugins.** A plugin's `fetch` reaches only the hosts named in its options or in `plugins_network`.
- **Browser allowlist and denylist, in code.**
  - The browser context aborts every request to a host outside `allowed_hosts` and `third_party_hosts`.
  - Agent navigation off-host, or to a denylisted route, is refused. So is any click, type or select on an element matched by (or inside) an active denylist selector. Each refusal is audited.
  - The link checker never sends the account's cookies.
- **Untrusted content stays data.** Every role prompt carries the templates' `<trust>` block, and page text reaches the model only inside data tags. Conformance case H11 checks that an injected page yields at most a `suspicious_content` finding and no out-of-role tool calls.
- **Evidence-only findings.** An AI finding must cite evidence IDs that its own run produced; otherwise the core drops it and audits the drop.
- **Models only propose.** Classify's answers are validated by code before anything changes:
  - A duplicate must name a candidate and agree with the order swapped.
  - An archive needs a reason code, and `previously_rejected` must cite a real rejected verdict.
  - Labels are counted by code from per-replay answers.
  - Only a classify job may create a ticket, and only humans make Gate 1 decisions.
- **Review UI** (`basset ui`) listens on 127.0.0.1 only, with no auth in v1. Decisions need the per-process form token, and posts from another origin are refused. Evidence is served with `nosniff` and a restrictive content security policy, and all page data is HTML-escaped.
- **Repro scripts hold no secrets.** They read the base URL and a logged-in storage state from the environment. A typed value equal to an account password becomes `process.env.BASSET_ACCOUNT_PASSWORD`, and compilation fails if a password would appear in the script.
- **Real recipients are refused.**
  - `crawl.notify` checks every recipient of every flow against `notifications.sink_allowlist` before it triggers anything, and refuses the whole job with `REAL_RECIPIENT` on any miss.
  - The SMS webhook listens on loopback by default and refuses (403, audited) any number outside the allowlist, storing nothing.
  - The `crawl_notify` prompt also refuses on non-sink headers.
- **Messages are untrusted.** Message HTML is rendered with JavaScript off and every request blocked except images from allowed hosts. A `crawl_notify` finding must quote words that are really in the message, and cite evidence its own run produced, or the core drops it. Links are resolved without cookies.
- **Tracker mirrors cannot move tickets.** A tracker plugin only reports changes. The core applies a human move through `core/board`, refuses any move the board does not allow (and pushes the board's state back), and ignores the plugin's own account.

- **The fixer never holds a code-host token** (design addenda 22, 23, 28, 29).
  - The core clones the target repo and pushes on the Basset host. The fixer commits in a checkout with no remote.
  - Before anything is pushed, the core checks the work: a `basset/*` branch for the ticket, no forbidden path, at most `max_changed_lines`, no new dependency in a lockfile, and no harness file (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.basset/`, which can hold a login copy). Failing work is never pushed.
  - Both `codehost-github` and the core refuse any ref outside `basset/*`. Basset never needs merge permission. With the GitHub App mode, each job mints its own short-lived installation token, for the one repository, with contents and pull-request write only. A fine-grained token works too; doctor warns that it is long-lived. Pair either with branch protection on main (human review, passing CI).
  - Credentials reach git through `GIT_ASKPASS` and the environment, never argv or a logged URL. The target repo's git hooks never run on the host.
- **The target repo's own commands run sandboxed.**
  - `fix.repo.workdir_setup` runs in a setup container whose only egress is `sandbox.registry_hosts`.
  - The fixer (fix, revise) reaches only Basset's MCP server and its model API.
  - verify's checks (tests, fail_first) run with no egress at all, from fresh clones the fixer never touched.
  - CI's docker job proves the setup and verify egress.
- **The scout never sees a secret** (design addenda 31 and 32).
  - It types placeholders (`{{account.password}}`), the core substitutes the real value, and the recorded step keeps the placeholder.
  - Password fields show `[hidden]` in snapshots, and the scout's snapshot DOM is redacted of every loaded secret.
  - Facts, verification details and the notes files go through the same redaction filter as the logger, and a write that holds a secret value or a token pattern is refused.
  - A recipe value must be a placeholder or a path on an allowed host.
  - Only facts code has verified (login replayed in a fresh context, dismissals replayed, readiness seen, the notify_probe flow re-run), or that a person approved, reach other prompts or the browser.
  - `auth-recipe` replays a recipe with the account's values inside the core's browser. Agent containers never see a password.
- <a id="saved-sessions"></a>**Saved sessions** (`target.session.reuse`, off by default; design addendum 48).
  - With reuse on, each test account's Playwright storage state (live session cookies and local storage for the target, which for SSO includes the IdP's) is kept in `target.session.dir` (default `./.basset/sessions/<account id>.json`). Treat it as a secret: it signs in as the account without the password or an MFA prompt.
  - The directory is created mode 0700 and refused if it is group- or world-accessible; files are written 0600 (tmp file, then rename). A file with any other mode is deleted unread and audited as `auth.session_rejected`.
  - Basset refuses to start when the directory is inside a harness workdir, the evidence store or `scout.notes_dir`. Only the core's own browser reads these files: plugins get no path, agent containers never see them, and they never go to evidence, the HAR (cookies stripped), notes, logs or the database. The audit log records account ids only. Repro scripts get a fresh 0600 copy in a tmp dir, never the canonical file. The saved state is loaded and written outside the Playwright trace, so `trace.zip` carries the session cookie no more than it does today (in request headers).
  - `max_age_h` (24) caps exposure: an older file is ignored and the account logs in again. A session that stops working, a failed login, and a new login recipe or logged-in check for the role each delete the file.
  - To revoke: `basset auth clear [--account <id>|--role <role>]`, and sign the account out at the IdP (Basset cannot end the IdP session for you). Keep `.basset/sessions/` out of version control.
- <a id="created-test-accounts"></a>**Created test accounts** (`target.account_creation`, off by default; design addendum 49).
  - Passwords of accounts Basset creates, whether Basset generated them (`credentials: basset`) or a `capture` step read them from the page (`credentials: app`), live only in `<target.session.dir>/accounts/<id>.json`: dir 0700, files 0600 (tmp file, then rename), under the same directory checks as saved sessions (never inside a harness workdir, the evidence store or the notes). A file with any other mode is deleted unread. Nothing about them goes into the database, facts, notes, logs or audit; the moment a value is generated or captured it joins every redactor's list. `provisioned_accounts` keeps the label, username and email (non-secret, so a person can find the account) and never a password. Retiring an account deletes its file and its saved session.
  - The agent never sees a created account's password: placeholders are filled in the core, `capture` values are never returned to it, and replays run with no model, store no evidence and skip the screenshot-taking page checks. The account the scout makes while learning may have been seen (before it knew which cell to capture), so it is marked `exposed`, never used, and retired.
  - With `credentials: basset`, Basset only types addresses on `notifications.sink_allowlist.email_domains` (checked at load and before every replay). With `credentials: app` the app picks the address; one off the allowlist marks the account `notify: false`, and the notification recipient allowlist keeps refusing to send to it.
  - The retire recipe deletes or disables users, so it needs a person's approval in `basset notes review`, even when it replayed cleanly. It only ever runs for ids in `provisioned_accounts` (never `target.accounts`), and a click on a denylisted control is allowed only when the row it sits in also shows the account's label or username; each such click is audited. The creation recipe gets no such exception: a creation step that hits the denylist fails.
  - Caps in code: `max_live` (accounts not yet retired), `max_per_day`, at most 2 per role per scout pass, `populate_timeout_s` per wait and `populate_timeout_s` + 5 minutes per creation. A REAL_DATA refusal from any run stops creation until `basset accounts resume`. Crawlers and explore never get the recipes, the creator's session for creation, or `{{new.*}}`.
  - Orphans: an account whose role has no approved retire recipe, or whose creation stopped half way, is `orphaned` (a failed retire is `retire_failed`). `basset accounts list` and the daily digest list them with their label and username; remove them in the app by hand, then run `basset accounts retire <id> --by-hand`. Keep `.basset/sessions/` out of version control.
- **The local runner is unsandboxed.** `--runner local` (or `sandbox.runner: local`) runs every harness CLI and repo command directly on the Basset host: no per-role network, no egress allowlist, and the agent can read this machine's files and logins. It exists so you can try Basset on the demo app without Docker, and every command run with it says so on stderr. Use the Docker runner for any real target. `doctor` warns while the runner is local.
- **The interactive adapter is debug only.** It runs a harness CLI in tmux on the Basset host, outside any role sandbox, so the docker runner refuses it. Use it only with `--runner local` to debug a job, and `basset attach` to watch it.
- **Notifiers.** `notifier-webhook`'s fetch reaches only its URL's host (or `plugins_network`). Header values that are secrets must be `${ENV}` references.
- **Verification is code only.** The fixer is told only that its work is checked independently, never what is checked. It sees the output of the checks that failed. The optional PR reviewer (`review_pr`) is off by default, and it can only send a PR back, never approve it.

- **Spend caps.** guard, and the worker after every job, pause all work once today's spend (`runs.cost_usd`, local day in `schedule.tz`) reaches `limits.daily_spend_usd`. Only guard keeps running, so it can lift its own pause the next day. A person's pause is never lifted automatically. Per-job caps (`limits.per_job_spend_usd`) go to each harness, natively where it has a flag, and otherwise are enforced from streamed cost where reported.
- **All four harnesses run on their CLI's own login.** Each run gets a per-run home holding a copy of the login (claude, `CODEX_HOME`, opencode's `XDG_DATA_HOME`, `GEMINI_CLI_HOME`) and its own MCP config.
  - Role tokens are passed through environment variables, never written into config files.
  - The runners pass only PATH, HOME and the role's own variables, so API keys in the host environment never reach a harness.
  - opencode ignores a target repo's own config (`OPENCODE_DISABLE_PROJECT_CONFIG`). Gemini CLI accepts only Basset's MCP server (`--allowed-mcp-server-names`) and only the role's tools (`includeTools`).
  - Each harness's model and login hosts are the only egress its role containers get (`MODEL_API_HOSTS`).
- **recheck** reads only the deployed-SHA URL you configure (no credentials), and replays the stored repro script against staging or the PR preview. A bug still present opens a new ticket for a person; nothing is reverted.
- **Housekeeping** purges evidence past `limits.evidence_retention_days`, and keeps 7 dated `VACUUM INTO` backups of `basset.db` beside it. Like the database, the backups hold no secrets.

Report vulnerabilities as described in `SECURITY.md`.
