# basset.yaml reference

<!-- Generated from packages/core/src/config/schema.ts by `bun scripts/config-reference.ts --write`. Do not edit by hand: CI fails when this file is stale. -->

Every key `basset.yaml` accepts, with its type and default. Unknown keys are errors. A string of the form `${NAME}` is read from the environment, and keys whose name contains `token`, `password` or `key` must hold such a reference. See [config.md](config.md) for how the sections fit together, and `examples/basset.yaml` for a complete config for the demo app.

| Key | Type | Required | Default | Notes |
| --- | --- | --- | --- | --- |
| `version` | `1` | yes |  |  |
| `name` | string | yes |  |  |
| `db` | string |  | `"./basset.db"` |  |
| `plugins` | list of string |  | `["@basset/plugins-oss"]` |  |
| `target` | section | yes |  |  |
| `target.base_url` | string | yes |  |  |
| `target.allowed_hosts` | list of string | yes |  |  |
| `target.third_party_hosts` | list of string |  | `[]` |  |
| `target.auth` | section or `null` |  | `null` |  |
| `target.auth.plugin` | string | yes |  |  |
| `target.auth.options` | map string → any |  | `{}` |  |
| `target.session` | section |  |  |  |
| `target.session.reuse` | boolean |  | `false` |  |
| `target.session.dir` | string |  | `"./.basset/sessions"` |  |
| `target.session.max_age_h` | number (>0..) |  | `24` |  |
| `target.session.login_timeout_s` | integer (>0..) |  | `15` |  |
| `target.accounts` | list of object | yes |  |  |
| `target.accounts[]` | section |  |  |  |
| `target.accounts[].id` | string | yes |  |  |
| `target.accounts[].role` | string | yes |  |  |
| `target.accounts[].username` | string | yes |  |  |
| `target.accounts[].password` | string | yes |  |  |
| `target.accounts[].email` | string |  |  |  |
| `target.accounts[].phone` | string |  |  |  |
| `target.accounts[].locale` | string |  | `"en-US"` |  |
| `target.account_creation` | section |  |  |  |
| `target.account_creation.enabled` | boolean |  | `false` |  |
| `target.account_creation.creator_role` | string | null |  | `null` |  |
| `target.account_creation.task` | string |  | `"Create one test account for the given role through the app's own UI"` |  |
| `target.account_creation.start` | string | null |  | `null` |  |
| `target.account_creation.roles` | list of string |  | `[]` |  |
| `target.account_creation.credentials` | `app` \| `basset` |  | `"app"` |  |
| `target.account_creation.populate_timeout_s` | integer (>0..) |  | `600` |  |
| `target.account_creation.email_template` | string | null |  | `null` |  |
| `target.account_creation.username_template` | string | null |  | `null` |  |
| `target.account_creation.max_live` | integer (0..) |  | `10` |  |
| `target.account_creation.max_per_day` | integer (0..) |  | `20` |  |
| `target.account_creation.ttl_h` | number (>0..) |  | `168` |  |
| `target.account_creation.pool` | map string → integer (0..) |  | `{}` |  |
| `target.denylist` | section |  |  |  |
| `target.denylist.selectors` | list of string |  | `["[data-danger]"]` |  |
| `target.denylist.routes` | list of string |  | `[]` |  |
| `target.expected_status` | map string → list of integer (-9007199254740991..) |  | `{}` |  |
| `discovery` | section |  |  |  |
| `discovery.sitemap` | string |  | `"auto"` |  |
| `discovery.route_sources` | list of string \| object |  | `[]` |  |
| `discovery.seeds` | list of string |  | `["/"]` |  |
| `discovery.pinned_flows` | list of object |  | `[]` |  |
| `discovery.pinned_flows[]` | section |  |  |  |
| `discovery.pinned_flows[].id` | string | yes |  |  |
| `discovery.pinned_flows[].task` | string | yes |  |  |
| `discovery.pinned_flows[].start` | string | yes |  |  |
| `discovery.explore` | section |  |  |  |
| `discovery.explore.max_depth` | integer (>0..) |  | `4` |  |
| `discovery.explore.max_pages` | integer (>0..) |  | `500` |  |
| `crawl` | section |  |  |  |
| `crawl.surfaces` | list of object |  | `[{"id":"app","routes":["/**"],"runs_per_day":2,"fresh_account":false}]` |  |
| `crawl.surfaces[]` | section |  |  |  |
| `crawl.surfaces[].id` | string | yes |  |  |
| `crawl.surfaces[].routes` | list of string | yes |  |  |
| `crawl.surfaces[].runs_per_day` | integer (0..) | yes |  |  |
| `crawl.surfaces[].fresh_account` | boolean |  | `false` |  |
| `crawl.modes` | list of `functional` \| `console` \| `usability` \| `visual` |  | `["functional","console","usability","visual"]` |  |
| `crawl.steps_per_run` | integer (>0..) |  | `40` |  |
| `crawl.slow_ms` | integer (>0..) |  | `7000` |  |
| `crawl.viewports` | list of object |  | `[{"w":1280,"h":800},{"w":375,"h":812}]` |  |
| `crawl.viewports[]` | section |  |  |  |
| `crawl.viewports[].w` | integer (>0..) | yes |  |  |
| `crawl.viewports[].h` | integer (>0..) | yes |  |  |
| `crawl.replays` | integer (0..) |  | `3` |  |
| `crawl.triage_min_label` | `confirmed` \| `flaky` \| `unconfirmed` |  | `"confirmed"` |  |
| `crawl.ignore` | section |  |  |  |
| `crawl.ignore.console` | list of string |  | `["ResizeObserver loop"]` |  |
| `crawl.ignore.network_hosts` | list of string |  | `[]` |  |
| `notifications` | section |  |  |  |
| `notifications.enabled` | boolean |  | `false` |  |
| `notifications.sink` | section |  |  |  |
| `notifications.sink.email` | string | null |  | `null` |  |
| `notifications.sink.sms` | string | null |  | `null` |  |
| `notifications.sink_options` | map string → map string → any |  | `{}` |  |
| `notifications.sms_webhook` | section |  |  |  |
| `notifications.sms_webhook.host` | string |  | `"127.0.0.1"` |  |
| `notifications.sms_webhook.port` | integer (0..65535) |  | `4318` |  |
| `notifications.sink_allowlist` | section |  |  |  |
| `notifications.sink_allowlist.email_domains` | list of string |  | `[]` |  |
| `notifications.sink_allowlist.phone_numbers` | list of string |  | `[]` |  |
| `notifications.trigger` | section |  |  |  |
| `notifications.trigger.plugin` | string | null |  | `null` |  |
| `notifications.trigger.options` | map string → any |  | `{}` |  |
| `notifications.template_header` | string |  | `"X-Template"` |  |
| `notifications.settle_s` | number (0..) |  | `5` |  |
| `notifications.opt_out` | section or `null` |  | `null` |  |
| `notifications.opt_out.steps` | list of object | yes |  |  |
| `notifications.opt_out.steps[]` | section |  |  |  |
| `notifications.opt_out.steps[].action` | `navigate` \| `click` \| `type` \| `select` \| `press` \| `check` \| `uncheck` | yes |  |  |
| `notifications.opt_out.steps[].target` | string |  |  |  |
| `notifications.opt_out.steps[].value` | string |  |  |  |
| `notifications.opt_out.undo_steps` | list of object |  | `[]` |  |
| `notifications.opt_out.undo_steps[]` | section |  |  |  |
| `notifications.opt_out.undo_steps[].action` | `navigate` \| `click` \| `type` \| `select` \| `press` \| `check` \| `uncheck` | yes |  |  |
| `notifications.opt_out.undo_steps[].target` | string |  |  |  |
| `notifications.opt_out.undo_steps[].value` | string |  |  |  |
| `notifications.flows` | list of object |  | `[]` |  |
| `notifications.flows[]` | section |  |  |  |
| `notifications.flows[].id` | string | yes |  |  |
| `notifications.flows[].via` | `ui` \| `trigger` | yes |  |  |
| `notifications.flows[].task` | string | yes |  |  |
| `notifications.flows[].account` | string |  |  |  |
| `notifications.flows[].start` | string |  |  |  |
| `notifications.flows[].steps` | list of object |  |  |  |
| `notifications.flows[].steps[]` | section |  |  |  |
| `notifications.flows[].steps[].action` | `navigate` \| `click` \| `type` \| `select` \| `press` \| `check` \| `uncheck` | yes |  |  |
| `notifications.flows[].steps[].target` | string |  |  |  |
| `notifications.flows[].steps[].value` | string |  |  |  |
| `notifications.flows[].params` | map string → any |  |  |  |
| `notifications.flows[].opt_out_first` | boolean |  | `false` |  |
| `notifications.flows[].expect` | list of object | yes |  |  |
| `notifications.flows[].expect[]` | section |  |  |  |
| `notifications.flows[].expect[].channel` | `email` \| `sms` | yes |  |  |
| `notifications.flows[].expect[].template` | string | yes |  |  |
| `notifications.flows[].expect[].within_s` | integer (>0..) | yes |  |  |
| `notifications.flows[].expect[].marketing` | boolean |  | `false` |  |
| `harness` | section |  |  |  |
| `harness.default` | string |  | `"claude-code"` |  |
| `harness.roles` | map (scout, explore, crawl_ui, crawl_notify, classify, fix, revise, review_pr) → object |  | `{}` |  |
| `harness.models` | map string → map string → string | null |  | `{}` |  |
| `harness.interactive` | section |  |  |  |
| `harness.interactive.inner` | `claude-code` \| `custom` |  | `"claude-code"` |  |
| `harness.interactive.command` | list of string \| null |  | `null` |  |
| `harness.timeout_s` | map (scout, explore, crawl_ui, crawl_notify, classify, fix, revise, review_pr) → integer (>0..) |  | `{"scout":600,"explore":120,"crawl_ui":900,"crawl_notify":300,"classify":180,"fix":2700}` |  |
| `scout` | section |  |  |  |
| `scout.enabled` | boolean |  | `true` |  |
| `scout.refresh_after_auth_failures` | integer (>0..) |  | `3` |  |
| `scout.refresh_cron` | string | null |  | `"0 5 * * 1"` |  |
| `scout.notes_dir` | string |  | `"./.basset/notes"` |  |
| `scout.notes_token_cap` | integer (>0..) |  | `1500` |  |
| `scout.repo_scout` | boolean |  | `false` |  |
| `scout.notify_probe` | map string → string |  | `{}` |  |
| `review_pr` | section |  |  |  |
| `review_pr.enabled` | boolean |  | `false` | (OPEN: open question 2) |
| `review_pr.harness` | string | null |  | `null` |  |
| `review_pr.model` | string | null |  | `null` |  |
| `recheck` | section |  |  |  |
| `recheck.deployed_sha_url` | string | null |  | `null` | (OPEN: design addendum 41) |
| `recheck.json_path` | string |  | `"sha"` |  |
| `fix` | section or `null` |  | `null` |  |
| `fix.repo` | section | yes |  |  |
| `fix.repo.url` | string | yes |  |  |
| `fix.repo.default_branch` | string |  | `"main"` |  |
| `fix.repo.workdir_setup` | string | null |  | `null` |  |
| `fix.test_cmd` | string | null |  | `null` |  |
| `fix.test_globs` | list of string |  | `["**/*.{test,spec}.*","**/test_*.py","**/*_test.go"]` |  |
| `fix.single_test_cmd` | string | null |  | `null` |  |
| `fix.forbidden_paths` | list of string |  | `[".github/**","infra/**","**/migrations/**","**/*.env*"]` |  |
| `fix.max_changed_lines` | integer (>0..) |  | `200` |  |
| `fix.max_open_prs` | integer (0..) |  | `5` |  |
| `fix.per_hour` | integer (0..) |  | `1` |  |
| `fix.revision_rounds` | integer (0..) |  | `1` |  |
| `fix.preview_url_template` | string | null |  | `null` |  |
| `schedule` | section |  |  |  |
| `schedule.tz` | string |  | `"UTC"` |  |
| `schedule.crawl.ui` | string | null |  | `"0 9,15 * * 1-5"` |  |
| `schedule.crawl.notify` | string | null |  | `"30 9 * * 1-5"` |  |
| `schedule.probe.timing` | string | null |  | `"0 10 * * 1-5"` |  |
| `schedule.map.explore` | string | null |  | `"0 6 * * 1"` |  |
| `schedule.sync` | string | null |  | `"*/5 * * * *"` |  |
| `schedule.guard` | string | null |  | `"0 * * * *"` |  |
| `schedule.digest` | string | null |  | `"0 17 * * 1-5"` |  |
| `schedule.housekeeping` | string | null |  | `"0 3 * * *"` |  |
| `schedule.accounts.maintain` | string | null |  | `"20 * * * *"` |  |
| `schedule.queue_poll_s` | number (>0..) |  | `30` |  |
| `concurrency` | map (map.explore, crawl.ui, crawl.notify, probe.timing, classify, fix, verify, revise, recheck, sync, guard, digest, housekeeping, scout.refresh, accounts.create, accounts.maintain) → integer (0..) |  | `{"crawl.ui":2,"crawl.notify":1,"probe.timing":1,"classify":2,"fix":1,"verify":1,"revise":1,"recheck":1,"map.explore":1,"scout.refresh":1,"accounts.create":1,"accounts.maintain":1}` |  |
| `limits` | section |  |  |  |
| `limits.daily_spend_usd` | number (0..) |  | `25` |  |
| `limits.per_job_spend_usd` | map (scout, explore, crawl_ui, crawl_notify, classify, fix, revise, review_pr) → number (0..) |  | `{"crawl_ui":1.5,"classify":0.3,"fix":5}` |  |
| `limits.precision_pause_below` | number (0..1) |  | `0.5` |  |
| `limits.evidence_retention_days` | integer (>0..) |  | `30` | (OPEN: open question 11) |
| `board` | section |  |  |  |
| `board.tracker` | string |  | `"tracker-local"` |  |
| `board.tracker_options` | map string → any |  | `{}` |  |
| `board.state_map` | map string → `new` \| `triage` \| `ready_to_fix` \| `fixing` \| `verifying` \| `in_review` \| `needs_human` \| `merged` \| `archived` \| `wont_fix` |  | `{}` |  |
| `code_host` | section or `null` |  | `null` |  |
| `code_host.plugin` | string | yes |  |  |
| `code_host.options` | map string → any |  | `{}` |  |
| `notifier` | section |  | `{"plugin":"notifier-console","options":{}}` |  |
| `notifier.plugin` | string | yes |  |  |
| `notifier.options` | map string → any |  | `{}` |  |
| `evidence` | section |  | `{"plugin":"evidence-local","options":{"dir":"./evidence"}}` |  |
| `evidence.plugin` | string | yes |  |  |
| `evidence.options` | map string → any |  | `{}` |  |
| `release_hook` | section or `null` |  | `null` |  |
| `release_hook.plugin` | string | null | yes |  |  |
| `release_hook.options` | map string → any |  | `{}` |  |
| `product_context` | section |  |  |  |
| `product_context.what_good_looks_like` | string | null |  | `null` |  |
| `product_context.known_quirks` | string | null |  | `null` |  |
| `product_context.needs_design_call` | string | null |  | `null` |  |
| `sandbox` | section |  |  |  |
| `sandbox.runtime` | `"docker"` |  | `"docker"` |  |
| `sandbox.runner` | `docker` \| `local` |  | `"docker"` |  |
| `sandbox.image_prefix` | string |  | `"basset"` |  |
| `sandbox.network` | `"per-role"` |  | `"per-role"` |  |
| `sandbox.cpus` | number (>0..) |  | `2` |  |
| `sandbox.memory_mb` | integer (>0..) |  | `4096` |  |
| `sandbox.registry_hosts` | list of string |  | `["registry.npmjs.org:443"]` |  |
| `plugins_network` | map string → list of string |  | `{}` |  |
| `production_hosts` | list of string |  | `[]` |  |
| `allow_production` | boolean |  | `false` |  |
| `review_ui` | section |  |  |  |
| `review_ui.port` | integer (>0..) |  | `4317` |  |
