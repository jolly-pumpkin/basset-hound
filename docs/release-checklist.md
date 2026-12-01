# Release checklist (M7)

## Outside install from the README alone (manual, pending)

Someone outside the project, on a clean machine, follows only `README.md` and `docs/quickstart.md`. Record each item as pass or fail, with notes.

- [ ] Clone, `bun install` and `bunx playwright install chromium` succeed with no other instructions.
- [ ] The demo app builds and starts. Mailpit starts from the documented command.
- [x] `basset doctor` explains every failing check in a way they could act on.
  2026-12-01 (first-run fixes, not an outside person): no Docker daemon, Claude Code signed in, no Codex, no Mailpit. `doctor` prints the runner first; with `--runner local` the Docker and image checks are `skip`, the Mailpit sink is a `warn`, every warn and fail has a `fix:` line, it exits 0 and creates no `basset.db`. Without `--runner local` the Docker line fails with its fix. The example config needs no fixer secrets and only checks Claude Code.
- [x] `basset --runner local init --no-scout --no-explore` builds routes.
  2026-12-01: 6 routes from the seeds and pinned flows (no sitemap in the demo). Next steps print with `--config` and `--runner local`, copyable as they are. Without `--runner local`, Docker-dependent commands stop with one line ("Docker isn't reachable (...). Start Docker, or run with --runner local.") and exit 1, no stack trace.
- [ ] `run probe.timing` and `run crawl.notify` find planted bugs (`basset jobs`, `basset ui`).
  2026-12-01: not verified; the browser download (cdn.playwright.dev) was blocked in the test container. What was verified: after a failed run, running the same `run` again prints `<kind> <id> failed <n> min ago and retries at <time>: <error>` and exits 1 instead of returning the stale error; `--now` reruns, `--new` replaces, and `jobs` shows `retrying <time>`. Seen once: `run crawl.notify --wait` with no Mailpit and no browser ran for over 10 minutes before it was stopped. That needs a look.
- [ ] With their own signed-in harness CLI (no API key), `basset scout` verifies a login, and `run crawl.ui` plus `tick` produce triage tickets.
- [ ] `basset triage` records a decision.
- [ ] They finished in under 15 minutes, excluding model time.
- [ ] Anything they had to ask about is fixed in the README or the quick start.

Status: **pending**. Two items checked on 2026-12-01 during the first-run fixes; the outside run itself is still to do.

## Nightly end-to-end run green 5 nights in a row (pending)

`.github/workflows/nightly.yml` runs nightly at 04:17 UTC. This item is measured after the change is merged to `main`.

## Public release (blocked)

Blocked by open question 1: written employer approval for publishing the core, and under whose name. Until then the repository stays private. Nothing is published to npm, and no binaries are released.
