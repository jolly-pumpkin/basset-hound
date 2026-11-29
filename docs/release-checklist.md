# Release checklist (M7)

## Outside install from the README alone (manual, pending)

Someone outside the project, on a clean machine, follows only `README.md` and `docs/quickstart.md`. Record each item as pass or fail, with notes.

- [ ] Clone, `bun install` and `bunx playwright install chromium` succeed with no other instructions.
- [ ] The demo app builds and starts. Mailpit starts from the documented command.
- [ ] `basset doctor` explains every failing check in a way they could act on.
- [ ] `basset init --no-scout --no-explore --runner local` builds routes.
- [ ] `run probe.timing` and `run crawl.notify` find planted bugs (`basset jobs`, `basset ui`).
- [ ] With their own signed-in harness CLI (no API key), `basset scout` verifies a login, and `run crawl.ui` plus `tick` produce triage tickets.
- [ ] `basset triage` records a decision.
- [ ] They finished in under 15 minutes, excluding model time.
- [ ] Anything they had to ask about is fixed in the README or the quick start.

Status: **pending** (not yet run).

## Nightly end-to-end run green 5 nights in a row (pending)

`.github/workflows/nightly.yml` runs nightly at 04:17 UTC. This item is measured after the change is merged to `main`.

## Public release (blocked)

Blocked by open question 1: written employer approval for publishing the core, and under whose name. Until then the repository stays private. Nothing is published to npm, and no binaries are released.
