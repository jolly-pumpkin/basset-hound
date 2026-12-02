# Basset hound

A small bug factory: three agent loops on a scheduler that find customer-visible bugs in a web app, check them,
and draft fixes, with one human gate in the middle.

| Loop | Default cadence | Does |
| --- | --- | --- |
| **hunter** | 09:00 and 15:00 | Uses the app through the browser tool its environment provides, from a random start page in a random mode (functional, console, usability, visual, timing, notifications) and files findings as `new`. No code access. |
| **verifier** | every 30 min | Dedupes and replays `new` findings, then sets `confirmed`, `duplicate` or `rejected` with a reason. Leaves a finding `new` when unsure. |
| **fixer** | hourly, one finding | Takes the oldest `approved` finding, writes a test that fails first, fixes it, commits. The runner pushes the branch and opens a draft PR. Refuses ambiguous findings and product or design calls. |

The loops never call each other. Each is a headless coding-agent run (Claude Code, Codex, OpenCode or Gemini CLI)
that reads and changes finding status in one SQLite file through the `basset finding` command:

```
new ──verifier──▶ confirmed ──human (basset review)──▶ approved ──runner──▶ fixing ──runner──▶ pr_open
 │                    │                                                       │
 └─▶ duplicate, rejected                                                      └─▶ refused
```

Basset itself is only four pieces, about 850 lines of TypeScript plus three prompts. It gives the agents no
tools beyond the `basset` command: they use the browser MCP servers and plugins their harness environment already
has.

1. **`basset.yaml`**: the target, start URLs, allowed origins, test inbox, the repo and its test command, and per
   role a harness (a command template), a model and a schedule.
2. **The runner**, `basset run <role>`: a per-role lock and daily cap, fills the role's prompt, pipes it to the
   harness in the run's evidence folder, and keeps the agent's last JSON line as the run summary. For the fixer it also
   makes the git worktree before the run and pushes and opens the draft PR after it, so the agent never holds a
   push token.
3. **The store and agent CLI**: `basset.db` (`findings`, `verdicts`, `runs`) and
   `basset finding add | list | show | set-status`, which checks each status change against the caller's role.
4. **Review**: `basset review` to approve or reject confirmed findings, `basset status` for what is running and where
   the findings stand.

## Quick start (demo app)

Needs Bun 1.4+ and a signed-in harness CLI with a browser tool (the example uses Claude Code with
[Playwright MCP](https://github.com/microsoft/playwright-mcp)). Full walk-through: [docs/quickstart.md](docs/quickstart.md).

```sh
bun install
bun run demo                                              # demo app with planted bugs on http://localhost:3100
claude mcp add --scope user playwright -- npx @playwright/mcp@latest --user-data-dir ~/.cache/basset-browser
# sign that browser in once as member@sink.test / demo-member (see the quick start)
bun run basset -c examples/basset.yaml run hunter         # one hunter run; findings land in .basset/basset.db
bun run basset -c examples/basset.yaml run verifier
bun run basset -c examples/basset.yaml review             # approve or reject what the verifier confirmed
bun fixtures/fixer-repo/build.ts .basset/fixer-repo       # a throwaway copy of the demo app for the fixer
bun run basset -c examples/basset.yaml run fixer
bun run basset -c examples/basset.yaml status
```

Then `basset start` to run the loops on their schedules (or call `basset run <role>` from cron):
[docs/scheduling.md](docs/scheduling.md).

## Commands

| Command | For |
| --- | --- |
| `basset start [roles...]` | start the scheduler in the background; each role runs on its schedule (`--foreground` for launchd, systemd, containers) |
| `basset stop [--now]` | stop the scheduler; runs in progress finish, or stop now with `--now` |
| `basset status [--json]` | scheduler up or not, each role running now or its next and last run, findings by status, precision, duplicate rate |
| `basset run hunter\|verifier\|fixer [--mode m] [--start-url u]` | one run now (cron calls this) |
| `basset run smoke [--harness h]` | one short run that checks a harness's shell, agent CLI, browser tool and summary line |
| `basset review` | approve (optional note for the fixer) or reject (with a reason) each confirmed finding |

The agents use one more command, `basset finding add | list | show | set-status`; you can use `basset finding list`
and `basset finding show <id>` to look closer.

`--config`/`-c` or `BASSET_CONFIG` selects `basset.yaml` (default `./basset.yaml`).

## Harnesses

A harness is a command template in `basset.yaml`. The runner fills `{model}`, `{prompt_file}` and a few more,
appends the role's `args` (permission and sandbox flags) and pipes the prompt on stdin. The harness brings its own
tools: whatever MCP servers, plugins and settings it loads normally, including the browser and its sign-in. Templates for
Claude Code, Codex, OpenCode and Gemini CLI are in [examples/basset.yaml](examples/basset.yaml); check a new one
with `basset run smoke --harness <name>`. The agent ends its reply with one line:
`{"role":"hunter","status":"ok|refused|blocked","summary":"...","finding_ids":[1]}`.

## Repository layout

| Path | What |
| --- | --- |
| `packages/basset` | the CLI, runner, store, review, loop |
| `prompts/` | `hunter.md`, `verifier.md`, `fixer.md` |
| `examples/basset.yaml` | config for the demo app |
| `fixtures/demo-app` | Next.js app with planted bugs, decoys and a product-call case (`expected.yaml`) |
| `fixtures/fixer-repo` | builds the demo app's answer-free copy the fixer works on |
| `docs/` | quick start, scheduling, security |

The earlier, much larger design (job queue, MCP server, plugins, Docker sandboxes, review UI) is at the `alpha` tag.

## Development

```sh
bun run lint && bun run typecheck && bun run test   # unit tests use stub harnesses, no model
bun run test:demo                                   # the demo app's own Playwright suite
```

Contributions need a DCO sign-off (`git commit -s`); see `CONTRIBUTING.md`. Licensed under Apache-2.0.
