# Architecture (as built in M1)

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
