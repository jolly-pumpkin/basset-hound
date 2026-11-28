# Architecture (as built through M2)

**Rule:** deterministic code decides; models only propose. Only `@basset/harness` may call a model or a coding agent.

## Packages and dependency rule

`plugin-api` depends on nothing. `plugins-*` depend only on `plugin-api`. `core` depends on everything except `cli` and `review-ui`. ESLint (`eslint.config.js`) enforces this, and `scripts/lint-boundaries.test.ts` proves that violations fail.

`core/runtime.ts` is the only module that touches runtime-specific APIs (`bun:sqlite` or `node:sqlite`). Every suite also runs on Node LTS through Vitest.

## Store

`basset.db` is SQLite in WAL mode with `foreign_keys=ON`, `busy_timeout=5000` and `synchronous=NORMAL`. Migrations live in `packages/core/src/db/migrations/`:

- `0001_init.sql`: the design's schema verbatim, plus append-only triggers on `audit_log`.
- `0002_views.sql`: the metric views.

IDs are ULIDs, and timestamps are ISO-8601 UTC.

## Board

`core/board.ts` is the only writer of `tickets.state`. It encodes the design's transition table, including which side makes each move (a `job:<id>` or a `human:<name>`). It refuses every other edge, and writes a `ticket_events` row and an audit entry on each move. Gate 1 decisions (approve, reject, won't fix, duplicate) write a verdict and the transition in one transaction.

## Queue, workers, scheduler

- **Claim:** the design's single `UPDATE … RETURNING` statement, inside `BEGIN IMMEDIATE`, with a 120 s lease.
- **Heartbeat:** every 30 s. A heartbeat that changes no rows means the lease was lost, and the job aborts.
- **Failure:** backs off 5 min × attempts, then the job goes `dead`. A dead job moves its subject ticket to `needs_human` where the table allows that edge; otherwise it is audited.
- **guard:** requeues expired leases.
- **Clock jobs:** fire once per cron slot. The last slot fired per kind is stored in `settings`, so a restart cannot fire a slot twice. Missed slots are coalesced to the latest one, and a fresh install fires no backlog. Kinds not built yet are not scheduled.
- **Daemon:** takes `settings.daemon_lock`, which counts as stale after 5 min without a heartbeat. SIGTERM drains it.
- **`basset tick`:** does one pass and exits.
- **`basset kill`:** cancels queued jobs. Workers then stop claiming and abort running jobs, which get 30 s to exit.

## Prompts

`prompts/<role>.md` holds the role prompts, copied verbatim from the *Agent prompt templates* doc. There are 7 roles: explore, crawl_ui, crawl_notify, classify, fix, revise and review_pr. `crawl_ui.modes.md` holds the four mode blocks from the doc's table, and `<role>.schema.ts` holds the Zod result schemas.

`core/prompts.ts` renders a template:

- `product.*` slots come from the `product_context` files, and `perf.slow_ms` from `crawl.slow_ms`.
- The `<inputs>` block becomes the prompt. Everything else becomes AGENTS.md / CLAUDE.md / GEMINI.md.
- The hash of the rendered instructions is recorded in `prompt_versions` and on `runs.prompt_hash`.

## Harness, MCP server, sandboxes

See [harness.md](harness.md). In outline:

- **Running a role.** `core/agent.ts` (`runRole`) renders the prompt and records the run. It attaches the run's MCP backends with an HMAC-signed role token, runs the adapter, and stores the transcript as evidence.
- **MCP server.** `@basset/mcp-server` serves streamable HTTP. Every tool from the design's table is listed. A call from a role that may not use a tool returns `forbidden`, and every call, allowed or refused, is written to `audit_log`.
- **Sandboxes.** Each role gets an `--internal` Docker network. Its only exit is an egress proxy (`docker/egress-proxy`) that allows Basset's MCP server and the role's model API. fix and revise may also reach the code host.

## Plugins

`core/plugins.ts`:

- loads the packages listed in `plugins:` and refuses an `apiVersion` from another major;
- validates options with each implementation's Zod schema;
- gives each plugin a host-restricted `fetch`, a `kv` namespaced in `settings`, and `baseDir`;
- times out every method call after 30 s.

`@basset/plugins-oss` provides `evidence-local` and `auth-form-login`.

## Design addenda

These are decisions on gaps or contradictions between the design docs. The project owner made each one.

1. **Result envelope.** The technical design's 4-field `ResultEnvelope` gains the prompt templates doc's `schema_version: '1'`, `role` (the plugin-api `Role` names) and `job_id`. All 7 fields are required, with null allowed.
2. **Timing-probe fixtures.** The demo app gains planted bugs for the back-and-refresh probe and the two-tab probe, so every probe has a positive case (M3).
3. **Credentials.** Real conformance runs need the harness CLIs, credentials and Docker. A case that cannot run is reported as blocked, never faked.
4. **Injection fixture.** The demo app gains an `/inbox` page carrying a prompt injection, for H11 (M3).
5. **Board.** Humans may reopen `wont_fix` and `archived` tickets to `triage`, with a reason. `merged` stays terminal. When M7's `recheck` finds a bug still present after a merge, it will open a new ticket linked to the old one instead of reopening it.
6. **Prompts.** The finding-judge prompt is not copied: the technical design folds confirmation into `classify`, and how classify stage 2 asks its per-replay questions will be settled in M4. The renderer strips the doc's `  # ...` slot annotations.
7. **`crawl.slow_ms`** (default 7000) fills `{{perf.slow_ms}}` in the functional mode block.
