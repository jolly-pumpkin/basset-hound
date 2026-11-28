# Configuration (`basset.yaml`)

One file per deployment. `basset config schema` prints the JSON Schema, which you can point your editor at for completion and validation. `examples/basset.yaml` is a complete example for the demo app.

Rules the loader enforces:

- **Unknown keys are errors**, at any depth (exit code 2).
- **Secrets are never literal.** A string of the form `${NAME}` is read from the environment at load time. Any key whose name contains `token`, `password` or `key` must hold such a reference, or the config is refused. Unset variables are refused too.
- **Production guard.** If `target.base_url` matches an entry in `production_hosts`, `init`, `tick` and `daemon` refuse to start unless `allow_production: true` is set.
- Relative paths (such as `db`) resolve against the config file's directory.

Required: `version: 1`, `name`, and `target` (`base_url`, `allowed_hosts`, `auth`, `accounts`). Everything else has defaults; run `basset config schema` to see them.

Settings marked OPEN in the design ship with their default behind config: `review_pr.enabled` (false) and `limits.evidence_retention_days` (30).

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
