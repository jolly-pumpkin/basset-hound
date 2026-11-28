# Basset hound

An open-source, harness-agnostic loop that hunts customer-visible UI and notification bugs, files them with proof, drafts fixes, and stops at three human gates (triage, PR review, merge).

> **Status:** milestones M0 (scaffold) and M1 (store, queue, config, CLI skeleton) are built. Crawling, classification, notifications and the fixer land in M2 to M7. See `docs/` for what works today.

## Quick start (demo app)

Needs Bun 1.4 or later (Node 22.18+ also works for the test suites).

```sh
bun install
bun run demo                                  # demo app with planted bugs on http://localhost:3100

cp examples/.env.example .env                 # fixture credentials only
bun run basset --config examples/basset.yaml init
bun run basset --config examples/basset.yaml run echo --wait   # queue + worker end to end
bun run basset --config examples/basset.yaml daemon            # scheduler and workers; Ctrl-C drains
```

Common commands: `basset jobs`, `basset inspect job <id>`, `basset tickets`, `basset ticket <id> approve|reject|wontfix|dup <other>|reopen`, `basset pause [kind|mode]`, `basset resume`, `basset kill`, `basset config schema`. Exit codes: 0 success, 1 user error, 2 config invalid, 3 paused or killed, 4 job failed.

## Repository layout

| Path | What |
| --- | --- |
| `packages/plugin-api` | Types and interfaces; the only package plugins import |
| `packages/core` | Config, SQLite store, queue, scheduler, board (ticket state machine), jobs |
| `packages/cli` | The `basset` binary |
| `packages/harness` | Harness adapters (FakeHarness today; claude-code and codex in M2) |
| `packages/{mcp-server,browser,notify,plugins-oss,review-ui}` | Scaffolded; built in later milestones |
| `fixtures/demo-app` | Next.js app with planted bugs, decoys and a product-call ticket (`expected.yaml`) |
| `examples/basset.yaml` | Config targeting the demo app |

## Development

```sh
bun run lint && bun run typecheck && bun test   # Bun
bun run test:node                               # same suites on Node LTS (Vitest)
bun run test:demo                               # demo app's Playwright suite (needs `bun run build` there first)
```

Contributions need a DCO sign-off (`git commit -s`); see `CONTRIBUTING.md`. Licensed under Apache-2.0.
