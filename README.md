# Basset hound

An open-source, harness-agnostic loop that hunts customer-visible UI and notification bugs, files them with proof, drafts fixes, and stops at three human gates (triage, PR review, merge).

> **Status:** these milestones are built:
>
> - M0: scaffold
> - M1: store, queue, config, CLI skeleton
> - M2: harness adapters, MCP server, sandboxes, prompts
> - M3: discovery and UI crawling
> - M4: classify, board, triage, metrics
> - M5: notification hunting
> - M6: fixer, verification, revise
> - M7: operations: the scout, digest, housekeeping, recheck, spend caps; opencode and gemini adapters; docs; nightly end-to-end run
>
> Pending: real-model conformance runs on a signed-in runner, the nightly run's five green nights, and an outside install from this README. The public release waits on approval (open question 1). See `docs/release-checklist.md`.

## Quick start (demo app)

The full walk-through, which needs no model for most of it, is [docs/quickstart.md](docs/quickstart.md). In short:

Needs Bun 1.4 or later (Node 22.18+ also works for the test suites).

```sh
bun install
bun run demo                                  # demo app with planted bugs on http://localhost:3100

cp examples/.env.example .env                 # fixture credentials only
# No Docker? Add --runner local after --config on every line: agents then run unsandboxed on this
# machine (fine for the demo app, never for a real target). With Docker, build the sandboxes once:
bun run basset --config examples/basset.yaml sandbox build       # the five per-role images (docker/*.Dockerfile)
bun run basset --config examples/basset.yaml doctor              # runner, config, plugins, harness CLIs, Docker; each problem has a fix: line
bun run basset --config examples/basset.yaml init                # capability probe, scout per account role, then routes
bun run basset --config examples/basset.yaml map review          # confirm routes, tasks and denylist proposals
bun run basset --config examples/basset.yaml run probe.timing --wait   # timing probes on pinned flows (no model)
bun run basset --config examples/basset.yaml run crawl.ui --wait       # one UI crawl (needs a harness CLI)
bun run basset --config examples/basset.yaml run crawl.notify --wait   # notification flows (Mailpit at :8025; see docs/config.md)
bun run basset --config examples/basset.yaml tick                # classify what the crawls found
bun run basset --config examples/basset.yaml triage              # Gate 1 in the terminal...
bun run basset --config examples/basset.yaml ui                  # ...or in the browser, on 127.0.0.1:4317
bun run basset --config examples/basset.yaml metrics             # precision, duplicate rate, cost, human load, coverage
bun run basset --config examples/basset.yaml daemon              # scheduler and workers; Ctrl-C drains
```

Common commands: `basset map list`, `basset prompts render <role>`, `basset harness test <name> [--report]`, `basset jobs [retry|cancel <id>]`, `basset inspect job <id>`, `basset sandbox build`, `basset tickets`, `basset triage`, `basset ticket <id> approve|reject|wontfix|dup <other>|reopen`, `basset ui`, `basset metrics [--since 14d]`, `basset pause [kind|mode]`, `basset resume`, `basset kill`, `basset config schema`. The global `--runner docker|local` (default `sandbox.runner`) applies to every command. Exit codes: 0 success, 1 user error, 2 config invalid, 3 paused or killed, 4 job failed.

## Repository layout

| Path | What |
| --- | --- |
| `packages/plugin-api` | Types and interfaces; the only package plugins import |
| `packages/core` | Config, SQLite store, queue, scheduler, board (ticket state machine), jobs |
| `packages/cli` | The `basset` binary |
| `packages/harness` | Harness adapters (claude-code, codex, opencode, gemini, interactive for debugging, FakeHarness), shared base behavior, Docker sandboxes |
| `packages/mcp-server` | Basset's MCP server: role tokens, every tool call audited |
| `packages/browser` | Playwright contexts, allowlist/denylist guard, signal collectors, timing probes |
| `packages/plugins-oss` | evidence-local, auth-form-login, auth-recipe, tracker-github, codehost-github, sink-mailpit, notifier-console, notifier-webhook, routes-openapi, routes-nextjs |
| `packages/review-ui` | The review UI (`basset ui`): Gate 1 with evidence inline, Hono on 127.0.0.1 |
| `packages/notify` | Message parsing and the deterministic notification checks |
| `prompts/` | Role prompts (the scout among them) and result schemas, copied from the prompt templates doc |
| `conformance/` | Harness conformance cases H1 to H11 and M4D, and the nightly end-to-end run |
| `docker/` | Per-role sandbox images and the egress proxy |
| `fixtures/demo-app` | Next.js app with planted bugs, decoys and a product-call ticket (`expected.yaml`) |
| `examples/basset.yaml` | Config targeting the demo app |

## Development

```sh
bun run lint && bun run typecheck && bun test   # Bun
bun run test:node                               # same suites on Node LTS (Vitest)
bun run test:demo                               # demo app's Playwright suite (needs `bun run build` there first)
BASSET_DEMO_URL=http://localhost:3100 bun run test:browser   # collectors, probes, discovery, crawl.ui, classify and 3 simulated days against the demo app
bun run basset harness test claude-code --report             # real conformance run (needs the CLI, credentials and Docker)
```

Contributions need a DCO sign-off (`git commit -s`); see `CONTRIBUTING.md`. Licensed under Apache-2.0.
