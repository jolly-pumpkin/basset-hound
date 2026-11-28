# Configuration (`basset.yaml`)

One file per deployment. `basset config schema` prints the JSON Schema, which you can point your editor at for completion and validation. `examples/basset.yaml` is a complete example for the demo app.

Rules the loader enforces:

- **Unknown keys are errors**, at any depth (exit code 2).
- **Secrets are never literal.** A string of the form `${NAME}` is read from the environment at load time. Any key whose name contains `token`, `password` or `key` must hold such a reference, or the config is refused. Unset variables are refused too.
- **Production guard.** If `target.base_url` matches an entry in `production_hosts`, `init`, `tick` and `daemon` refuse to start unless `allow_production: true` is set.
- Relative paths (such as `db`) resolve against the config file's directory.

Required: `version: 1`, `name`, and `target` (`base_url`, `allowed_hosts`, `auth`, `accounts`). Everything else has defaults; run `basset config schema` to see them.

Settings marked OPEN in the design ship with their default behind config: `review_pr.enabled` (false) and `limits.evidence_retention_days` (30).
