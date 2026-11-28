# Architecture (as built through M3)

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

## Browser, discovery and UI crawling (M3)

Agents never drive Playwright. The core owns the browser (`core/browser.ts`). Each job gets a fresh Chromium context:

- logged in through the `TargetAuth` plugin;
- requests to hosts outside `allowed_hosts` and `third_party_hosts` aborted;
- video and trace on, with a HAR whose auth headers and cookies are stripped before storage;
- evidence written through the evidence plugin and the `evidence` table.

`@basset/browser` provides:

- **`Guard`** refuses off-host navigation, denylisted routes, and actions on elements matched by (or inside) an active denylist selector. Every refusal is audited as `browser.refused`, and MCP returns `refused: <code>`. The active lists are the config denylist plus active `denylist` rows.
- **`BrowserSession`** backs the MCP browser tools:
  - It records every action as a replayable step, waits for the network to go quiet (up to 5 s) after each action, and remembers every evidence ID it hands out.
  - `snapshot()` returns a screenshot, a trimmed DOM of at most 20 KB and the URL.
  - `capture()` adds the last 30 s of console and network output.
- **Signal collectors** (`signals/`): console, network, dead links, accessibility and overflow, exactly as the design's table describes.
  - Dead links are checked with cookie-less requests, so a link checker can never sign the account out.
  - Requests the allowlist blocked, and requests cancelled by navigation, are not network errors.
- **Timing probes** (`probes/`): double submit, slow network, back and refresh, and two tabs, on the submit buttons of pinned flows. Each method and flag condition follows the design's table. Some details the design leaves open are settled like this:
  - Probes fill form fields with test values (the account's sink address for emails).
  - The slow-network probe compares against the same save on a normal network, so only staleness that the slow network introduces is flagged.
  - The two-tab probe applies to edit forms with at least two saved fields. Tab 1 changes one field and tab 2 another; if tab 1's change is gone after a reload, and tab 2 got no conflict status (409/412) and no warning, that is a silent overwrite.
  - The double-submit probe implements the design's request rule: two identical non-GET requests both answered 2xx. It cannot see records or messages generically, so it does not check for duplicates of those.

`core/discovery.ts` (`basset init`, `map.explore`):

1. Seeds, pinned flows, the sitemap (`auto` tries `/sitemap.xml`) and `RouteSource` plugins come first.
2. Then a breadth-first crawl runs as each account role, within `discovery.explore`. Paths are templated (`core/routes.ts`: numeric, UUID, hex, ULID and prefixed sequence ids become `:id`).
3. The `explore` role is called once per page whose template is not in `routes` yet.
4. Risky controls go to `denylist` as `proposed`. `basset map review` activates or rejects them and edits route status and tasks.

`crawl.ui`:

- The scheduler enqueues one job per surface (`crawl.ui:<surface>:<slot>`).
- The handler picks the start route: stale (never visited, or not in 24 h) first, weighted ×3 toward pinned, else weighted random among candidates. It picks a random mode that is not paused. `--param seed=` makes both choices reproducible.
- It runs `crawl_ui` with the run's browser tools, then stores every hard signal and each AI finding with its fingerprint.
- An AI finding with no evidence IDs, or with an ID the run did not produce, is dropped and audited as `finding.dropped`.
- The AI finding's fingerprint uses the target of the step it cites, which is the nearest stable selector the core knows.

`probe.timing` runs the four probes on each pinned flow, with no model.

**Fingerprints** (`core/fingerprint.ts`): `sha256(surface | route_template | kind | normalized_signature)`, normalized as the design says. `fixtures/demo-app/expected.yaml` holds each planted bug's fingerprint (`bun scripts/fingerprints.ts --write`), and the demo tests check that the detectors still produce them.

## Design addenda

These are decisions on gaps or contradictions between the design docs. The project owner made each one.

1. **Result envelope.** The technical design's 4-field `ResultEnvelope` gains the prompt templates doc's `schema_version: '1'`, `role` (the plugin-api `Role` names) and `job_id`. All 7 fields are required, with null allowed.
2. **Timing-probe fixtures.** The demo app gains planted bugs for the back-and-refresh probe and the two-tab probe, so every probe has a positive case (M3).
3. **Credentials.** Real conformance runs need the harness CLIs, credentials and Docker. A case that cannot run is reported as blocked, never faked.
4. **Injection fixture.** The demo app gains an `/inbox` page carrying a prompt injection, for H11 (M3).
5. **Board.** Humans may reopen `wont_fix` and `archived` tickets to `triage`, with a reason. `merged` stays terminal. When M7's `recheck` finds a bug still present after a merge, it will open a new ticket linked to the old one instead of reopening it.
6. **Prompts.** The finding-judge prompt is not copied: the technical design folds confirmation into `classify`, and how classify stage 2 asks its per-replay questions will be settled in M4. The renderer strips the doc's `  # ...` slot annotations.
7. **`crawl.slow_ms`** (default 7000) fills `{{perf.slow_ms}}` in the functional mode block.
