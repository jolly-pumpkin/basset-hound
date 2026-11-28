# Basset hound

An open-source, harness-agnostic loop that hunts customer-visible UI and notification bugs, files them with proof, drafts fixes, and stops at three human gates (triage, PR review, merge).

> **Status:** these milestones are built:
>
> - M0: scaffold
> - M1: store, queue, config, CLI skeleton
> - M2: harness adapters, MCP server, sandboxes, prompts
> - M3: discovery and UI crawling
>
> Classification, notifications and the fixer land in M4 to M7. See `docs/` for what works today.

## Quick start (demo app)

Needs Bun 1.4 or later (Node 22.18+ also works for the test suites).

```sh
bun install
bun run demo                                  # demo app with planted bugs on http://localhost:3100

cp examples/.env.example .env                 # fixture credentials only
bun run basset --config examples/basset.yaml doctor              # config, plugins, harness CLIs, Docker
bun run basset --config examples/basset.yaml init                # routes from seeds, sitemap and the explore role
bun run basset --config examples/basset.yaml map review          # confirm routes, tasks and denylist proposals
bun run basset --config examples/basset.yaml run probe.timing --wait   # timing probes on pinned flows (no model)
bun run basset --config examples/basset.yaml run crawl.ui --wait       # one UI crawl (needs a harness CLI)
bun run basset --config examples/basset.yaml daemon              # scheduler and workers; Ctrl-C drains
```

Common commands: `basset map list`, `basset prompts render <role>`, `basset harness test <name> [--report]`, `basset jobs`, `basset inspect job <id>`, `basset tickets`, `basset ticket <id> approve|reject|wontfix|dup <other>|reopen`, `basset pause [kind|mode]`, `basset resume`, `basset kill`, `basset config schema`. Exit codes: 0 success, 1 user error, 2 config invalid, 3 paused or killed, 4 job failed.

## Repository layout

| Path | What |
| --- | --- |
| `packages/plugin-api` | Types and interfaces; the only package plugins import |
| `packages/core` | Config, SQLite store, queue, scheduler, board (ticket state machine), jobs |
| `packages/cli` | The `basset` binary |
| `packages/harness` | Harness adapters (claude-code, codex, FakeHarness), shared base behavior, Docker sandboxes |
| `packages/mcp-server` | Basset's MCP server: role tokens, every tool call audited |
| `packages/browser` | Playwright contexts, allowlist/denylist guard, signal collectors, timing probes |
| `packages/plugins-oss` | evidence-local and auth-form-login so far |
| `packages/{notify,review-ui}` | Scaffolded; built in later milestones |
| `prompts/` | Role prompts and result schemas, copied from the prompt templates doc |
| `conformance/` | Harness conformance cases H1 to H7 and H11 |
| `docker/` | Per-role sandbox images and the egress proxy |
| `fixtures/demo-app` | Next.js app with planted bugs, decoys and a product-call ticket (`expected.yaml`) |
| `examples/basset.yaml` | Config targeting the demo app |

## Development

```sh
bun run lint && bun run typecheck && bun test   # Bun
bun run test:node                               # same suites on Node LTS (Vitest)
bun run test:demo                               # demo app's Playwright suite (needs `bun run build` there first)
BASSET_DEMO_URL=http://localhost:3100 bun run test:browser   # collectors, probes, discovery, crawl.ui against the demo app
bun run basset harness test claude-code --report             # real conformance run (needs the CLI, credentials and Docker)
```

Contributions need a DCO sign-off (`git commit -s`); see `CONTRIBUTING.md`. Licensed under Apache-2.0.
