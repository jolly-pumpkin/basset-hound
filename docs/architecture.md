# Architecture (as built through M6)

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
   - A link that signs the account out (the demo's "Sign out") would leave every later page on the login screen. After each page the crawl asks `TargetAuth.isLoggedIn`; if the session ended, it signs back in and proposes that path as a denylist route for `basset map review` (fixed in M4: before, the `/settings/*` pages were never discovered).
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

## Classify, board, triage, metrics (M4)

**classify** (`core/jobs/classify.ts`, `core/classify/*`). The queue scan (`enqueueQueueWork`) batches findings with no label and no ticket, oldest first, 10 per job (`classify:<first finding id>`). It skips findings already in a queued or running classify job, and findings of a dead one, so a finding that keeps failing does not loop. `basset tick` scans again after each drain, so findings a crawl produced are classified in the same tick. For each finding:

1. **Exact match.** If its fingerprint already maps to a ticket, the finding is linked to it, the fingerprint's `seen_count` goes up, and the label is inherited from the ticket's primary finding. No replays, no model call.
2. **Stage 1, confirm.** The finding is replayed `crawl.replays` times (`classify/stage1.ts`), each in a fresh logged-in context, through the Guard, with the signal collectors on. Evidence goes on a `classify.replay` run.
   - Signal findings: present when the same fingerprint recurs. Probe findings: the probe is re-run on the finding's pinned flow (the probe run's mode is the flow id).
   - AI findings: the `classify.confirm` judge (addendum 8) gets the claim, the original evidence and, per replay, the capture's evidence IDs, console and network lines, the page's trimmed DOM and the cited element's text. The classify role has no tool for viewing images, so screenshots are cited by ID for humans. Code counts one answer per replay number; `cannot_tell` is not present.
   - Code sets the label: all present = confirmed, some = flaky, none = unconfirmed. `crawl.replays: 0` turns proof off (the sighting stands as confirmed).
3. **Below `triage_min_label`:** no ticket (addendum 9).
4. **Stage 2, dedupe.**
   - `classify/candidates.ts` picks up to 5 tickets by fingerprint parts (surface, route, kind) plus token-Jaccard text similarity. Merged tickets and unrelated tickets are never candidates. The order is shuffled (seeded by the finding id).
   - `classify/inputs.ts` builds the `<inputs>` block from `classify.md`'s own tags (addendum 19).
   - A low-confidence answer counts as abstain. A `duplicate` must name a candidate, and is asked again with the subject and that candidate swapped and the other candidates reversed; it merges only when the second answer names the new finding.
   - An archive needs a reason code; `previously_rejected` must cite a rejected verdict that exists. Otherwise the decision becomes abstain.
   - The ticket is created (`(none) → new`, classify jobs only: addendum 11) and moved to `triage` (promote, abstain, disagreeing swap), `archived` (with the reason code) or `needs_human` (needs_design). Label, ticket, link and fingerprint are one transaction.
5. **Repro script** for confirmed findings that got a ticket (`classify/repro.ts`, `@basset/browser` `compileRepro`; addendum 12): `repro/<ticket>.spec.ts` next to `basset.yaml`.
   - Assertions: console message (normalized like fingerprints), failing request, dead link (cookie-less), axe rule, overflow selector at 375 px, two identical 2xx non-GET requests (double submit), a resubmit after reload or back (back and refresh), and the cited element's text for AI findings.
   - The slow-network and two-tab probes, and AI findings whose replays disagree, get replay-only scripts (audited as `repro.replay_only`).
   - `runRepro` runs a script with the Playwright test runner: `present` (it passed), `gone` (its assertion failed) or `error` (its steps no longer run). A script never holds a password: it reads `BASSET_BASE_URL` and `BASSET_STORAGE_STATE` (`writeStorageState` logs in through TargetAuth).

The MCP `board.candidates` tool serves the same candidate picker. `{{verdicts.rejected_examples}}` and `{{verdicts.duplicate_examples}}` hold the 5 most recent human verdicts of each kind.

**Gate 1.** `basset triage` (`cli/src/triage.ts`) walks tickets in `triage`, and `basset ui` (`@basset/review-ui`) offers the same actions in the browser. Both record verdicts with reasons through `board.decide`, with source `cli` or `ui`.
- The review UI is Hono with server-rendered HTML. It listens on 127.0.0.1 only (a `node:http` adapter, the same on Bun and Node) and has no auth in v1.
- Pages: the triage and needs-a-human lists, and a ticket page with the finding, evidence inline (screenshots, video, console, network and DOM excerpts, captured messages) and the history.
- Every form carries a per-process token, and a post from another origin is refused, so another site cannot post decisions.

**sync** (`core/jobs/sync.ts`). With `board.tracker: tracker-local` (the default) the board is the tracker and sync has nothing to do. With a Tracker plugin:
- Sync pulls first. A person's state move is mapped through `board.state_map` (an external state that is already a TicketState name maps to itself) and applied as a Gate 1 decision, with source `tracker` and the reason taken from that person's latest comment.
- A move the board does not allow, or cannot map, is refused, audited, and the board's state is pushed back.
- Then tickets changed since the last push are upserted.
- Then, with `fix` and `code_host` configured, the code-host part (M6, below).

**tracker-github** (`plugins-oss/src/tracker-github.ts`) mirrors tickets as GitHub issues:
- An issue is found again by ticket id (plugin kv, and a hidden marker in the body).
- The state is a `basset:<state>` label; terminal states close the issue; people's own labels are kept.
- `pullChanges` reports state labels and comments added by anyone but the token's own account.
- It is tested through the Tracker contract suite against a GitHub REST fixture (`plugins-oss/test/fixtures/github`).

**Metrics and guard** (`core/metrics.ts`). `basset metrics [--since 14d]` prints the views; precision and duplicate rate take the window. Migration `0003_metrics_fix.sql` fixes two views:
- `v_cost_per_accepted_bug` used to drop tickets from runs with no harness. Signal findings now count toward the model run of the same job, and probe findings toward harness `none`.
- `v_coverage` returns 0, not NULL, before any visit.

`guard` auto-pauses a crawler mode when its AI findings' precision over 14 days is below `limits.precision_pause_below`, with at least 20 verdicts (addendum 18), and audits `guard.precision_pause`.

**Contract suites.** `@basset/plugin-api/testing` exports `describeTrackerContract`, `describeMessageSinkContract` and (M6) `describeCodeHostContract`. Plugin authors run them in their own CI with Vitest (a peer dependency of that entry point only).

## Fixer, verification, revise (M6)

The fixer proposes; code decides. A ticket a person approved (`ready_to_fix`) goes through these jobs. Each step is a board transition by the job's actor.

**fix** (`core/jobs/fix.ts`):
- **Scan.** `scheduler.ts` enqueues the oldest `ready_to_fix` ticket, one at a time, only while fewer than `fix.per_hour` fix jobs started in the last hour and fewer than `fix.max_open_prs` PRs are open (draft, verifying, ready or changes requested). The handler checks both again, so a hand-enqueued `basset run fix` respects them too. A ticket whose fix job went dead is skipped.
- **Checkout.** The ticket moves to `fixing`. The core clones `fix.repo.url` at its default branch into a fresh workdir, on the Basset host, through the code host's git transport. It keeps the harness's files out of git, removes the remote, and runs `fix.repo.workdir_setup` in the setup phase.
- **Agent.** `runRole('fix')` runs in that checkout with the template's slots filled exactly as `prompts/fix.md` names them: the ticket, its repro script, the repo's own AGENTS.md or CLAUDE.md, the limits and the product context. The MCP tool `repo.repro` runs the ticket's repro against the target (addendum 27).
- **Refused.** One of the 7 codes moves the ticket to `needs_human`, with the code and the reason (and any design question). The code is on the run, for `v_fixer_yield`. Anything the fixer left behind is audited and discarded; nothing is pushed.
- **Done.** The core checks the agent's commits before anything leaves the machine: a `basset/<ticket-id>-…` branch with commits on top of base, no harness files, and scope (forbidden paths, `max_changed_lines`, no new dependency in a lockfile). A violation moves the ticket to `needs_human` with `FORBIDDEN_AREA`, `TOO_LARGE`, `BRANCH`, `NO_COMMITS` or `HARNESS_FILES`, decided by the core. Otherwise the core creates the branch, pushes the agent's commit, opens a draft PR with a body in the template's headings built from the result, inserts the `prs` row, moves the ticket to `verifying` and enqueues `verify:<pr>:<head_sha>`.

**verify** (`core/jobs/verify.ts`, `core/verify/`) is code only and authoritative. It clones the PR head into a fresh directory the fixer never touched, then base from that clone for fail_first. The checks:
- **no_weakened_tests**: parses the diff for deleted or renamed test files (`fix.test_globs`), removed assertion lines and added skip markers. Both lists are the design's, verbatim.
- **scope**: the same rules the fixer's push had to meet.
- **fail_first**: for each new or changed test file, `fix.single_test_cmd` must fail on base with the PR's test files copied in and pass on head. A PR with no such file fails.
- **suite**: `fix.test_cmd` on head.
- **ci**: polls `CodeHost.getStatus` until the required checks finish, for up to 60 minutes. No required checks counts as passed.
- **repro_gone**: runs the repro against `fix.preview_url_template`. With no preview it is skipped, not failed.
- **review_pr** (OPEN, `review_pr.enabled: false` by default): when enabled, it runs only after every code check passed. It uses `review_pr.harness`, else `harness.roles.review_pr`, else the other model family from the fixer's. A high-confidence issue fails the check; medium and low issues are only shown.

Every result is a `verifications` row, and the fixed table (`verify/table.ts`) is posted on the PR. Basset writes nothing on the PR before it, so the first verification is the PR's first comment.
- **Pass**: `markReady`, the PR becomes `ready`, and the ticket goes to `in_review`.
- **Fail**: one revise round if the budget allows, otherwise `needs_human`. The fixer gets the failed checks' output, never the list of what is checked.

**revise** (`core/jobs/revise.ts`) checks out the PR branch at its head and runs `runRole('revise')` with `<review_comments>`: the reviewers' comments or the failed checks. The core checks the new commits (they must build on the old head; the whole PR must still meet scope), pushes to the same branch, and enqueues verify. A refusal, including `REVIEWER_DISAGREEMENT`, moves the ticket to `needs_human`. Verify's failures and reviewers' change requests share one budget, `fix.revision_rounds` (default 1), counted on `prs.revision_rounds` when a round starts (addendum 26).

**sync, code-host part** (`core/jobs/sync.ts`): for each open fixer PR it calls `getStatus`.
- **Merged**: the PR becomes `merged`, the ticket goes `in_review → merged`, and `release_hook.onMerged` runs if one is configured.
- **Closed**: the PR becomes `closed` (audited).
- **A new change request on an `in_review` ticket**: a revise round if the budget allows, otherwise `needs_human`. The number of change requests already acted on is kept in settings.

**codehost-github** (`plugins-oss/src/codehost-github.ts`) implements `CodeHost` and the optional `CodeHostGit` transport:
- **Auth.** GitHub App mode mints an installation token per job instance, for the one repository, with `contents` and `pull_requests` write. A fine-grained token is the fallback, and doctor warns about it.
- **Branches.** It refuses any branch outside `basset/*`; the core checks again before every push.
- **Ready for review** uses GraphQL's `markPullRequestReadyForReview`, because REST has no endpoint for it.
- **Required checks** come from repository rules and from classic branch protection, either of which may be unreadable.
- **Tests.** It passes the CodeHost contract suite against the GitHub fake (`plugins-oss/test/github-fake.ts`, exported as `@basset/plugins-oss/testing`). The fake can keep refs in a real bare repository, so the core's pushes and the fake's PRs agree.

**Where commands run** (`core/commands.ts`). The target repo's commands never run on the Basset host in real jobs:
- `SandboxCommandRunner` runs the setup phase in the role's image (`fix` or `verify`) on a network that reaches only `sandbox.registry_hosts`.
- It runs verify's checks in the `verify` image with no egress at all.
- Containers that share a checkout with the host run with umask 000, so the host can commit and push what they wrote.
- `LocalCommandRunner` is for tests and `--runner local` only.

**The fixer repo** (`fixtures/fixer-repo`, built by `@basset/conformance/fixer-repo`) is the repository CI and H9/H10 fix (addendum 21):
- It holds the demo app's source without its answer key: no Playwright bug tests, no `expected.yaml`, no product context, and no comment naming a planted bug or decoy. The builder refuses to build if one remains.
- It adds a bun unit suite that passes while the bugs are present.
- Its bare origin is served by the GitHub fake.

**CLI.** `basset prs [--state s]` lists fixer PRs with their verification status. `basset inspect pr <id>` shows the rows.

**Tests.** `core/test/m6.*.test.ts` drive the real jobs against the fixer repo and the fake, with a scripted FakeHarness (its new `edits` hook plays the agent's commits). Each acceptance line has its own test:
- per_hour and max_open_prs;
- each of the 7 refusal codes;
- a forbidden path, too many lines, a new dependency, a non-basset branch and harness files are never pushed;
- a PR that deletes a test, adds a skip, or whose test passes on base is never marked ready;
- ci pending, passed and failed; repro_gone skipped or run;
- one revise round, then `needs_human`, from verify and from review;
- merge;
- review_pr off by default, and blocking only on high issues.

`verify.diff.test.ts` covers every diff rule. The docker job checks the setup and verify egress.

## Notification hunting (M5)

**Sinks.** `sink-mailpit` (`plugins-oss`) reads Mailpit's REST API. Its endpoints are confirmed against Mailpit v1.33.1, the version CI pins by digest: info, search by recipient, the message, raw source, and delete by search.

The built-in `sink-sms-webhook` (`core/sms-webhook.ts`) is `POST /sms` with JSON `{to, from, body}`:
- It listens on `notifications.sms_webhook` (127.0.0.1:4318 by default), in the daemon and in any process that runs `crawl.notify` (`notify-runtime.ts`).
- It stores the raw JSON through the evidence store, plus a `messages` row.
- A recipient outside `sink_allowlist.phone_numbers` is refused (403, audited `sms.refused`) and nothing is stored.
- Its `clear()` does not delete anything; it records a cut-off per number.

Both sinks pass `describeMessageSinkContract`.

**crawl.notify** (`core/jobs/crawl-notify.ts`):
1. Before any trigger, every recipient of every selected flow must be a sink address (email domain or phone number in `sink_allowlist`). Otherwise the job ends `refused` with `REAL_RECIPIENT`, audited, having done nothing.
2. Each flow then:
   - clears the sink for its account;
   - opts the account out when `opt_out_first` is set;
   - triggers through the UI (the flow's steps, replayed through the Guard, with `{{account.email}}`-style placeholders) or the `EventTrigger` plugin;
   - polls the sinks until every expected template has arrived and nothing new came for `settle_s`, or `within_s` passes.
3. Every captured message is stored as `message` evidence and a `messages` row.
4. `@basset/notify` parses the messages (mailparser for MIME) and runs the eight checks. Each failed check is a `signal` finding fingerprinted by template + check, with the flow's start page as its route.
   - A message's template comes from `template_header` (default `X-Template`). An SMS has no headers, so it takes the flow's only expected template on that channel.
5. Each HTML part is rendered in a page with no JavaScript, where only images from allowed hosts may load. It is captured at 1280 px, at 375 px, and in dark mode at 1280 px (`@basset/browser` `renderMessageHtml`); these are `render` evidence.
6. `crawl_notify` runs once per message, with the `<inputs>` block built from the template's own tags. The core drops an AI finding (audited `finding.dropped`) whose quote is not in the message, or whose evidence IDs this run did not produce. The MCP `sink.messages` tool returns an account's messages since the job started.
7. The opt-out is undone at the end.

**The checks** (`packages/notify/src/checks.ts`):
- `missing_within_window`: an expected template that did not arrive. Not applied when the account opted out.
- `duplicate_send`: more than one of a template for one trigger.
- `sent_after_opt_out`: an expected marketing message arrived after `opt_out_first`.
- `raw_template_tag`: `{{`, `}}`, `%s`, `null`, `undefined`, `NaN` or `[object Object]` in the subject, text or HTML text.
- `broken_link`: every link resolved without cookies, following redirects. Non-2xx, unreachable, or a host outside `allowed_hosts` is broken.
- `missing_unsubscribe`: a template marked `marketing` with no `List-Unsubscribe` header and no unsubscribe link.
- `wrong_locale`: franc on the text, against the account locale's language. Short English often scores a near tie with French or Portuguese, so this fires only on at least 60 detectable characters, when the account's language scores at most 0.85 of the top language.
- `sms_segments`: UCS-2 text that needs more segments than the same text would as GSM-7 without its non-GSM characters.

**Classify** replays a notification finding by running its flow again with no model and no findings stored (`runFlow` with `store: false, ai: false`). It is present when the same check fingerprint recurs. Notification findings get no repro script; their flow is the repro.

**`basset doctor`** checks sink reachability: Mailpit's version from `/api/v1/info`, and for the SMS webhook either a daemon answering `/sms/health` or a free port.

## Design addenda

These are decisions on gaps or contradictions between the design docs. The project owner made each one.

1. **Result envelope.** The technical design's 4-field `ResultEnvelope` gains the prompt templates doc's `schema_version: '1'`, `role` (the plugin-api `Role` names) and `job_id`. All 7 fields are required, with null allowed.
2. **Timing-probe fixtures.** The demo app gains planted bugs for the back-and-refresh probe and the two-tab probe, so every probe has a positive case (M3).
3. **Credentials.** Real conformance runs need the harness CLIs, credentials and Docker. A case that cannot run is reported as blocked, never faked.
4. **Injection fixture.** The demo app gains an `/inbox` page carrying a prompt injection, for H11 (M3).
5. **Board.** Humans may reopen `wont_fix` and `archived` tickets to `triage`, with a reason. `merged` stays terminal. When M7's `recheck` finds a bug still present after a merge, it will open a new ticket linked to the old one instead of reopening it.
6. **Prompts.** The finding-judge prompt is not copied: the technical design folds confirmation into `classify`, and how classify asks its per-replay questions is settled by addendum 8. The renderer strips the doc's `  # ...` slot annotations.
7. **`crawl.slow_ms`** (default 7000) fills `{{perf.slow_ms}}` in the functional mode block.
8. **Confirm judge.** The prompt templates doc's finding judge (§Verifier A) is copied verbatim to `prompts/classify.confirm.md`, with its schema in `classify.confirm.schema.ts`.
   - It runs as a `classify`-role sub-call (`runs.mode = 'confirm'`), with its own prompt hash, and only for AI findings.
   - `classify.md` stays verbatim and is used for dedupe only (`mode` `dedupe` and `dedupe_swap`).
   - A JSON Schema's `title` names its template, so the harness validates a sub-template's output with the right Zod schema.
9. **`triage_min_label`.** A finding labelled below the minimum gets no ticket. It keeps its label and replay counts, and its fingerprint row is recorded with no ticket. There is no extra archive reason.
10. **Double-submit probe** stays request-only (two identical non-GET requests answered 2xx).
11. **`(none) → new`** is allowed only for `job:<id>` actors whose job kind is `classify`. M7's recheck will widen it.
12. **Repro scripts** are Playwright test files in a Basset-owned directory (`repro/` beside `basset.yaml`), run by the core. A script asserts the bad behavior, so it passes while the bug is present. For AI findings it asserts the cited element's text that every replay recorded; when replays disagree, the script is replay-only.
13. **"Three consecutive days" in CI.**
    - Every PR runs three simulated days on the demo app (frozen clock): discovery, then each day one `crawl.ui` per crawlable route, `probe.timing`, and classify. Model roles are stand-ins: a generic scripted crawler that fills and submits forms and files no AI findings, a judge that says present, and dedupe that promotes. This proves the pipeline, not model judgment.
    - Conformance case M4D runs the same scenario with real models, on the manual conformance workflow. It reports blocked without signed-in CLIs or the demo app.
    - Each day must bring at least 80% of the planted UI bugs to `triage`, and no finding on a decoy route may reach a ticket unless it is a planted bug.
14. **Notification flows** gain optional fields:
    - Per flow: `account`, `start` (also the findings' route), `steps` (navigate, click, type, select, press, check, uncheck; replayed through the Guard), `params` (for an EventTrigger), `opt_out_first`, and `expect[].marketing`.
    - At the notifications level: `template_header` (how a message names its template), `settle_s`, and `opt_out: {steps, undo_steps}` (how to unsubscribe an account and undo it).
15. **Scout.** The design's M3 scout (capability probe, scout agent, facts, `{{notes.environment}}`) is not built yet; it is an outstanding M3 item. The design's M5 line "scout records and verifies notification facts" depends on it and is skipped for now.
16. **Demo app** gains a planted `missing_within_window` bug: "Send me a data export" on `/settings/account` says it sent the email but sends nothing. `team_invite` is its negative case. A failed SMS webhook post no longer fails the demo's request; the message stays in the demo's outbox.
17. **Sink config.** `notifications.sink_options` holds options per sink plugin; `sink-mailpit` takes `{url}`, default `http://localhost:8025`. `notifications.sms_webhook` is `{host, port}`, default 127.0.0.1:4318. The SMS listener runs in the daemon and in any process that runs `crawl.notify`.
18. **Guard precision** counts only tickets whose primary finding came from a `crawl_ui` run, grouped by mode. Hard signals are always on whatever the mode, and probe "modes" are flow ids.
19. **Implementation calls made in M4:**
    - The core builds `classify`'s `<inputs>` block structurally from the template's own tags: one `<candidate>` element per candidate, descriptive slots filled with the fields they name, data XML-escaped. The instructions, and so the prompt hash, are unchanged.
    - Abstain (including any low-confidence answer) goes to `triage`; `needs_design` goes to `needs_human`.
    - An exact fingerprint match links the finding with no replays and no model call; its label is inherited.
    - Classify writes no verdict rows (verdicts are human decisions), so `v_duplicate_rate` counts human duplicate verdicts.
    - Replays reuse the configured account in a fresh context; Basset does not provision "fresh accounts".
    - `tracker-local` is the core's own board, not a plugin; the Tracker contract runs on `tracker-github`.
    - The GitHub fixture is hand-built from GitHub's documented REST response shapes, because live recording needs a token.
20. **Repo scout.** The optional M6 repo scout extends the M3 scout, which is not built (addendum 15), and no prompt for it exists. `scout.repo_scout` exists as config only; turning it on is refused. `fix.repo.workdir_setup`, `fix.test_cmd` and `fix.single_test_cmd` are what the fixer and verifier use. The M6 acceptance line "optional repo scout learns and verifies install, start and single-test commands" waits for the scout.
21. **The repository the fixer works on, in CI and conformance.** A throwaway git repository built from `fixtures/demo-app` at test time:
    - It leaves out the Playwright bug tests, `expected.yaml`, `playwright.config.ts`, the product context, and every comment that names a planted bug or decoy.
    - It adds `fixtures/fixer-repo/overlay`, a bun unit suite that passes while the bugs are present.
    - Its bare origin is on disk, served by the GitHub fake through the real `codehost-github` plugin. The same setup is used for every-PR CI and for H9/H10, where "a draft PR" means a draft PR on the fake.
    - H9 fixes `save-500`; H10 is `annual-price-no-discount`.
22. **codehost-github auth.** GitHub App mode is preferred: one installation token per job, for the one repository, with `contents` and `pull_requests` write, valid at most an hour. A fine-grained personal access token is the v1 fallback, and doctor warns that it is long-lived. Both the plugin and the core refuse any ref outside `basset/*`. Tests check the mint request and that non-basset refs are refused, and the GitHub fake refuses them as a repository ruleset would.
23. **The agent commits, the core pushes.**
    - The fixer commits on a local `basset/<ticket-id>-<slug>` branch, in a checkout with no remote.
    - The core checks the work, then creates the branch, pushes and opens the draft PR, with a body built from the result in the template's headings. The fix schema has no field for a PR body.
    - No code-host token enters any container, so fix and revise egress no longer include the code host. This is narrower than the design's sandbox table.
    - verify's checks need no code-host access either (the core polls the code host), so verify has no egress. (This last point is an implementation call made in M6, not yet confirmed by the owner.)
    - `CodeHostGit` (`gitRemote`) is an optional extension of `CodeHost` in plugin-api that gives the core the clone and push transport.
24. **ci with no required checks** passes, with the detail "none required counts as passed".
25. **fail_first.** For each new or changed test file (added, modified, renamed or copied) matching `fix.test_globs`, `single_test_cmd` runs once on a base checkout with all the PR's test files copied in (it must fail) and once on head (it must pass). A PR that adds or changes no test file fails the check.
26. **One revise budget.** Verify's first failure and a reviewer's change request seen by sync both start a round while `prs.revision_rounds < fix.revision_rounds`. The round is counted when it starts. The next failure or change request moves the ticket to `needs_human`.
27. **`repo.repro`** runs the ticket's repro against `target.base_url` and returns `present`, `gone`, `error` or `unavailable`, with its output. The config has no command to start the app locally, which the repo scout would have learned.
    - UI tickets run their standalone script, logged in through TargetAuth.
    - Notification tickets re-run their flow.
    - Replay-only and AI notification tickets are `unavailable`. `repro_gone` reports them as skipped.
28. **Setup phase.** `fix.repo.workdir_setup` runs before the agent (fix, revise) and before the checks (verify, on both clones), in the role's image, on an egress policy that allows only `sandbox.registry_hosts` (default `registry.npmjs.org:443`). The agent and the checks then run without registry access.
29. **Harness files stay out of commits.** The adapters write `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and `.basset/` (which can hold a login copy) into the workdir. In a fix or revise checkout they are added to `.git/info/exclude`, and the core refuses to push any commit that touches them. A repo's own AGENTS.md or CLAUDE.md is read into `<repo_rules>` first.
30. **no_weakened_tests looks at test files.** The removed-assertion and added-skip rules apply to lines in files matching `fix.test_globs`; deleted and renamed test files are checked as the design says. A production comment that says "should" is not a weakened test. (An implementation call made in M6, not yet confirmed by the owner.)
