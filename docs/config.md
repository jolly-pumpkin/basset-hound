# Configuration (`basset.yaml`)

One file per deployment. `basset config schema` prints the JSON Schema, which you can point your editor at for completion and validation. `examples/basset.yaml` is a complete example for the demo app.

Rules the loader enforces:

- **Unknown keys are errors**, at any depth (exit code 2).
- **Secrets are never literal.** A string of the form `${NAME}` is read from the environment at load time. Any key whose name contains `token`, `password` or `key` must hold such a reference, or the config is refused. Unset variables are refused in sections that are in use; one that only an unused section references (for example `code_host` while `fix` is not set, or a sink that is not selected) is a warning.
- **Production guard.** If `target.base_url` matches an entry in `production_hosts`, `init`, `tick` and `daemon` refuse to start unless `allow_production: true` is set.
- Relative paths (such as `db`) resolve against the config file's directory.
- **Runner.** `sandbox.runner: docker` (default) runs each agent role in its own sandbox; build the images with `basset sandbox build`. `local` runs them unsandboxed on this machine, for trying Basset on the demo app only. The global `--runner docker|local` flag overrides it for one command.

Required: `version: 1`, `name`, and `target` (`base_url`, `allowed_hosts`, `accounts`). Everything else has defaults. Every key, type and default is listed in [config-reference.md](config-reference.md), which is generated from the schema.

## Auth and the scout

- `target.auth: {plugin, options}` picks the TargetAuth plugin (e.g. `auth-form-login`). If it is not set, `auth-recipe` replays the scout's verified login recipe for each account role.
- `target.session` controls logins. `login_timeout_s` (15) is the per-step wait during login, for `auth-recipe`, `auth-form-login` (unless their own `timeout_ms` is set) and the scout's login check; set about 120 for an SSO MFA push. `reuse` (false) saves each account's Playwright storage state in `dir` (`./.basset/sessions`) after one login and reuses it until it stops working or is older than `max_age_h` (24). Off, every browser job logs in from scratch. `basset auth login|status|clear` manage the saved sessions. See [security.md](security.md#saved-sessions).
- `target.account_creation` (off by default; design addendum 49) teaches Basset to create test accounts through the app's own UI and replay that with no model:
  - `enabled` (false). On, `basset init` runs one `scout.account` pass per role in `roles` after the login scout; `basset scout --accounts [--role]` reruns it.
  - `creator_role` (null): the role of a configured account that performs the creation (logged in through TargetAuth; turn on `target.session.reuse` so its MFA push happens once per saved session). null = a logged-out signup.
  - `task` and `start`: what the scout is asked to do, and an optional start page.
  - `roles` (`[]`): roles Basset may create, one recipe each.
  - `credentials` (`app`): `app` = the app generates the credentials and capture steps read them back; `basset` = Basset generates them (`email_template`, `username_template`) and types them in. With `basset`, `email_template` (e.g. `basset+{{rand}}@sink.test`) must be on `notifications.sink_allowlist.email_domains`.
  - `populate_timeout_s` (600): the longest a `wait_until` step may wait for an asynchronous generator.
  - `max_live` (10), `max_per_day` (20), `ttl_h` (168): caps and retirement age. `pool` (`{}`): accounts to keep ready per role (0 = create on demand).
  - `basset accounts create --role <r> | list | retire <id>|--expired [--by-hand] | resume`. `crawl.surfaces[].fresh_account` (false), or `basset run crawl.ui --param fresh_account=true`, gives each run a fresh account, retired afterwards. Retire recipes need a person's approval in `basset notes review`. See [security.md](security.md#created-test-accounts).
- The scout section:
  - `enabled` (true). `basset init` runs the capability probe and one scout run per account role.
  - `refresh_after_auth_failures` (3). guard queues `scout.refresh` for a role after this many `AUTH_WALL` / `SESSION_LOST` runs in 24 h.
  - `refresh_cron` (`0 5 * * 1`): the weekly refresh.
  - `notes_dir` (`./.basset/notes`): where the human-readable notes go.
  - `notes_token_cap` (1500): the size of `{{notes.environment}}` per role prompt.
  - `repo_scout` (false): learn and verify the install, start and test commands. `fix.repo.workdir_setup`, `fix.test_cmd` and `fix.single_test_cmd` win when set. With it on, the last two may be null.
  - `notify_probe` (`{}`): `{ <account role>: <flow id> }`, the harmless notification flow the scout may trigger and code re-runs to verify notification facts.
- `harness.interactive: {inner: claude-code | custom, command}`: the debug-only interactive adapter (tmux; `basset attach`).
- `discovery.route_sources`: RouteSource plugin ids, or `{plugin, options}` (`routes-openapi: {file | url, methods, base_path}`, `routes-nextjs: {dir, dist_dir}`).
- `notifier`: `notifier-console` (default; `{stream}`) or `notifier-webhook` (`{url, headers, timeout_ms}`; header values holding secrets must be `${ENV}` references).

Settings marked OPEN in the design ship with their default behind config: `review_pr.enabled` (false) and `limits.evidence_retention_days` (30).

## Fixer (M6)

`fix` turns on the fixer. `code_host` must be set with it.

- `fix.repo: {url, default_branch, workdir_setup}`:
  - `url` names the repository (`owner/name` is taken from it).
  - `workdir_setup` installs dependencies in the setup phase, which may reach only `sandbox.registry_hosts` (default `['registry.npmjs.org:443']`).
- `fix.test_cmd` runs the suite. `fix.single_test_cmd` runs one test file; `{file}` is replaced by its quoted path. `fix.test_globs` say which files are tests.
- `fix.forbidden_paths`, `fix.max_changed_lines`: limits the fixer's commits must meet before the core pushes them. verify checks them again.
- `fix.max_open_prs`, `fix.per_hour`: how fast fixes start.
- `fix.revision_rounds` (default 1): revise rounds per PR, shared by failed verifications and reviewers' change requests.
- `fix.preview_url_template` (e.g. `https://pr-{number}.preview.example.com`): where `repro_gone` runs the repro. Without it, `repro_gone` is skipped.
- `code_host: {plugin: codehost-github, options}`:
  - `repo`: `owner/name`.
  - Exactly one of `app: {app_id, private_key, installation_id}` (preferred; a short-lived token per job) or `token` (a fine-grained token; doctor warns it is long-lived).
  - Optional: `api_url` (GitHub Enterprise Server) and `git_url`.
- `review_pr: {enabled, harness, model}` (OPEN, off): the optional PR reviewer. `harness` defaults to the other model family from the fixer's.

## Notifications (M5)

`notifications` turns on `crawl.notify`. `examples/basset.yaml` has a flow for every demo template.

- `sink: {email, sms}`: plugin ids (`sink-mailpit`, and the built-in `sink-sms-webhook`).
- `sink_options: {<plugin id>: {...}}`: options for sink plugins, e.g. `sink-mailpit: { url: http://localhost:8025 }`.
- `sms_webhook: {host, port}`: where the built-in SMS webhook listens (default `127.0.0.1:4318`). Point the app's SMS provider stub at `http://<host>:<port>/sms`.
- `sink_allowlist: {email_domains, phone_numbers}`: every recipient must match before any trigger. Otherwise the job refuses with `REAL_RECIPIENT`.
- `template_header` (default `X-Template`): the header that names a message's template.
- `settle_s` (default 5): after the expected messages arrive, how long to wait for duplicates.
- `opt_out: {steps, undo_steps}`: how to unsubscribe an account, used by flows with `opt_out_first: true`, and how to undo it.
- `flows[]`: `{id, via: ui|trigger, task, account?, start?, steps?, params?, opt_out_first?, expect: [{channel, template, within_s, marketing?}]}`.
  - Step actions: `navigate`, `click`, `type`, `select`, `press`, `check`, `uncheck`.
  - Values may use `{{account.email}}`, `{{account.phone}}` and `{{account.id}}`.
