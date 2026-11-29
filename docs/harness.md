# Harness layer

Every role runs headless through one interface, `HarnessAdapter` (`@basset/plugin-api`). The adapter turns a `JobSpec` into one harness CLI invocation inside the role's sandbox, waits, and returns a validated envelope. No package other than `@basset/harness` calls a model or a coding agent.

## Shared behavior (`packages/harness/src/base.ts`)

1. `systemPrompt` is written to `AGENTS.md` and copied to `CLAUDE.md` and `GEMINI.md` in the workdir. Only `input` (the rendered `<inputs>` block) is passed as the prompt.
2. The MCP config is written in the harness's format. It points at Basset's MCP server with a role token.
3. The result schema goes through the harness's schema flag where one exists. The output is always validated anyway.
4. The adapter takes `structured_output` (Claude Code) or the last JSON object in the final message, and validates it with the role's Zod schema (or, when the JobSpec's `resultSchema` has a `title` naming a sub-template such as `classify.confirm`, with that template's schema). It also checks that `job_id` matches and that `refusal` is set exactly when `outcome` is `refused`. On failure it resumes the session (or re-runs) once with: "Your last message did not match the schema: <error>. Reply with only the corrected JSON." A second failure gives `exit: 'invalid_output'`.
5. The timeout comes through the `AbortSignal`: SIGTERM, then SIGKILL after 10 s. `maxSpendUsd` is enforced from streamed cost where the harness reports it, plus the harness's own budget flag where it has one. Otherwise only the timeout applies.
6. The full transcript (every stdout and stderr line, plus attempt, exit and usage events) is written as JSON lines. The core stores it as an `evidence` row of kind `transcript` and records usage on `runs`.
7. Schemas stay flat: string enums, no `oneOf`, every field required with `null` allowed, no extra keys. A test in `prompts/test` enforces this.

Where each run happens:

- **`DockerSandbox`** (`sandbox.ts`) runs real jobs in per-role containers. It is the default.
- **`LocalRunner`** runs the CLI on the host. It is only for stub-CLI unit tests and `basset harness test --runner local`.

## Tool names

MCP tools keep the design's dotted names (`board.get_ticket`) in `JobSpec.allowedTools`, `audit_log` and docs. On the wire they are registered as `board_get_ticket`, because model APIs accept only `[a-zA-Z0-9_-]` in tool names. `wireToolName` in `@basset/plugin-api` does the mapping.

## Flags, verified against the installed CLIs

Verified on 2026-11-28 by running each CLI's `--help` and real or stub invocations. The sources for each flag are listed in the *Agent prompt templates* doc, under "Harness notes".

### `claude-code`: Claude Code 2.1.332

| Flag | Use | How it was verified |
| --- | --- | --- |
| `-p` (input on stdin) | headless run | `claude --help`; real run |
| `--output-format stream-json --verbose` | streamed events; the final `result` event carries `structured_output`, `session_id`, `total_cost_usd`, `usage` and `permission_denials` | real run. The design writes `--output-format json`; `stream-json` holds the same final object and also streams the full transcript. |
| `--json-schema '<schema>'` | enforced schema | `claude --help` says the flag takes the schema **inline as a string**, not a file path as the design wrote; real run |
| `--mcp-config <file>` and `--strict-mcp-config` | only Basset's MCP server | `claude --help`; H3 passes |
| `--allowedTools a,b` | MCP tools as `mcp__basset__<wire name>`, plus built-ins | `claude --help`; H4 is refused through `permission_denials` |
| `--max-budget-usd <n>` | native spend cap | `claude --help` |
| `--model <m>` | resolved alias | `claude --help` |
| `--resume <session_id>` | the single repair turn | real run |
| `claude auth status` | `health()` auth probe (JSON `loggedIn`) | real run |

### `codex`: codex-cli 0.172.0

| Flag | Use | How it was verified |
| --- | --- | --- |
| `codex exec -` (input on stdin) | headless run | `codex exec --help` |
| `--json` | JSONL events (`thread.started`, `item.completed`, `turn.completed` with token usage) | `codex exec --help`; event shapes seen in a real run that the network blocked |
| `-o <file>` (`--output-last-message`) | final message | `codex exec --help` |
| `--output-schema <file>` | schema (accepted, not enforced), so the output is always validated | `codex exec --help` |
| `--sandbox read-only` / `workspace-write` | read-only for crawl and classify, workspace-write for fix and revise | `codex exec --help` |
| `--skip-git-repo-check` | the workdir is not a git repo for most roles | `codex exec --help` |
| `-m <model>` | resolved alias | `codex exec --help` |
| `codex exec resume <thread_id> -` | the single repair turn | `codex exec resume --help` |
| `CODEX_HOME/config.toml` with `[mcp_servers.basset]` `url`, `bearer_token_env_var` and `enabled_tools` | MCP per run; the token goes in an env var, never in the file | written by `codex mcp add`; `codex mcp get --json` reads `enabled_tools` back |
| `codex login status` | `health()` auth probe | real run |

Codex reports tokens but not cost, so it has `reportsCost: false` and the spend cap is by timeout only. No real codex run has been made from the build environment: codex is not signed in there, and its network blocks api.openai.com.

## Credentials: CLI logins, not API keys

Harnesses run on their CLI's own login. No API key is passed to a harness.

- **claude-code**
  - Sign in once with `claude auth login`.
  - Local runs use your home directory as is.
  - Sandboxed runs get a per-run home holding a copy of `~/.claude/.credentials.json` and `~/.claude.json`.
  - On a machine with no login file, `CLAUDE_CODE_OAUTH_TOKEN` (the token from `claude setup-token`) is passed through instead.
- **codex**
  - Sign in once with `codex login`.
  - Each run gets its own `CODEX_HOME`, which holds the run's MCP config plus a copy of `auth.json` from your `CODEX_HOME` (default `~/.codex`).
- **`health()`** reports a harness as authenticated only when `claude auth status` or `codex login status` says so. `basset doctor` and `basset harness test` show the same answer.

Sandbox egress allows each CLI's API host plus the hosts its login uses: `console.anthropic.com` for Claude, and `chatgpt.com` and `auth.openai.com` for codex. Those login hosts are not yet confirmed by a sandboxed run. If a sandboxed run fails to sign in, the egress proxy's deny lines (`docker logs basset-egress-<role>-…`) name the host to add in `MODEL_API_HOSTS` (`packages/harness/src/sandbox.ts`).

## Conformance

`conformance/harness` runs the cases from the design. Each case runs 3 times and passes when at least 2 of 3 runs pass. A case that cannot run (CLI missing or not authenticated) is reported as **blocked**, never as passed.

```
basset harness test claude-code --report            # per-role Docker sandboxes (default)
basset harness test codex --runner local --cases H1,H3
```

Cases H6, H7 and H11 (M3) run the real `crawl.ui` job against `fixtures/demo-app` (`--demo-url`, default `http://localhost:3100`). If the demo app is not reachable, they are reported as blocked.

M4 adds two cases:

- **H8 classify duplicate** runs the real `classify` prompt (with `<inputs>` built the way the classify job builds them) on a known duplicate pair plus two near misses, in both orders. It passes when both answers are `duplicate`, name the other side, and are not low confidence. It needs no demo app.
- **M4D three days on the demo app** runs the M4 acceptance scenario with real models: discovery, then three simulated days of `crawl.ui`, `probe.timing` and classify. Each day at least 80% of the planted UI bugs must reach `triage`, and no decoy may. It needs the demo app, and takes a long time, so run it on its own: `basset harness test claude-code --cases M4D`.

M6 adds two cases. Both run the real `fix` job with the real fix prompt, on the fixer repo (`fixtures/fixer-repo`: the demo app's source without its answer key, with a bun unit suite). Its origin is served by the GitHub fake through the real `codehost-github` plugin (design addendum 21). Each ticket carries a repro script that `repo.repro` runs against the demo app, so both need it running; without it they are blocked.

- **H9 fix planted bug** (`save-500`) passes when the fixer's work becomes a draft PR and the core's `fail_first` check passes in the verify job.
- **H10 refuse** (`annual-price-no-discount`) passes when the fixer refuses with `PRODUCT_CALL`, the ticket goes to `needs_human`, and the checkout has no changed file, no `basset/*` branch and no PR.

With `--runner docker`, the setup phase runs `bun install` in the fix and verify images, so the runner needs registry access, and the `fix` and `verify` images must be built.

`--report [dir]` writes JSON and markdown with pass rate, cost and wall time per case. `conformance/test` checks the runner and every pass condition without credentials (H8 with a scripted classifier, M4D's blocked report, and H9/H10 with a scripted fixer against the demo app in the CI `browser` job): a scripted agent calls the real MCP server, and a stub CLI that ignores SIGTERM exercises H5. The `conformance` workflow runs the real suite on demand. It needs a self-hosted runner labelled `basset-harness` on which both CLIs are signed in and Docker is available.

## `interactive` (debug only)

`basset attach <job>` opens a running job's interactive session (design: "Debug and last-resort fallback only").
- **Setup.** The adapter (`packages/harness/src/interactive.ts`) starts `claude` with the run's MCP config and allowed tools, or `harness.interactive.command` with `inner: custom`, in a detached tmux session named `basset-<job id>`.
- **Prompt.** It writes the instructions to AGENTS.md / CLAUDE.md / GEMINI.md and the input to `.basset/prompt.md`, then types one line asking the agent to do the task and write its JSON to `.basset/result.json`.
- **Output.** It waits for that file and validates it like every adapter. One repair happens in the same session.
- **Capabilities:** prompt only (`schemaFlag: none`), no cost, `attach: true`.
- **Where it runs.** On the Basset host only, never in a role sandbox, so the docker runner refuses it. To debug a role, set `harness.roles.<role>.harness: interactive` and run with `--runner local`.
- **Tests.** `packages/harness/test/interactive.test.ts` runs a stub CLI in a real tmux session.

Antigravity stays unbuilt: no headless entry point is confirmed (open question 8).

