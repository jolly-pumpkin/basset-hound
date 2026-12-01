# Quick start

Run all three loops once against the demo app (a Next.js app with planted bugs), then point Basset at your own
app and schedule it. Allow 20 minutes; the agent runs take 1 to 5 minutes each.

## 1. Install

You need:

- [Bun](https://bun.sh) 1.4 or later, and Node 22+ (the browser MCP server runs with `npx`);
- Google Chrome (the default browser; set `browser.channel: chromium` and run `npx playwright install chromium` to
  use Playwright's Chromium instead);
- one harness CLI, signed in with its own login: [Claude Code](https://docs.claude.com/en/docs/claude-code)
  (`claude`) is what `examples/basset.yaml` uses. Codex, OpenCode and Gemini CLI templates are there too.

```sh
git clone https://github.com/jolly-pumpkin/basset-hound && cd basset-hound
bun install
bun run demo          # the demo app on http://localhost:3100; leave it running
```

In another terminal, from the repo root. `bun run basset` is the `basset` command; `-c` picks the config:

```sh
alias basset='bun run basset -c examples/basset.yaml'
```

## 2. Sign in once

```sh
basset login
```

A browser window opens on the demo app. Sign in as `member@sink.test` / `demo-member`, then close the window. The
session stays in `.basset/profile`. Each run gets a fresh copy of it; agents never sign in, and report `blocked`
when the session has expired. Run `basset login` again then.

## 3. Hunt

```sh
basset run hunter                                   # random start page and mode
basset run hunter --mode functional --start-url /settings
basset finding list
basset finding show 1
```

The hunter explores for 20 to 40 browser actions and files at most 3 findings. Its screenshots, console and
network excerpts are under `.basset/evidence/<run_id>/`; the full agent transcript is in
`.basset/runs/<run_id>/output.log`. A run that ends without the final JSON line is recorded as `error`.

Modes: `functional`, `console`, `usability`, `visual`, `timing`, and `notifications`. Notifications needs a test
inbox: start [Mailpit](https://mailpit.axllent.org) (`docker run -p 1025:1025 -p 8025:8025 axllent/mailpit`) and
the demo app with `SMTP_URL=smtp://localhost:1025 bun run demo`.

## 4. Verify and review

```sh
basset run verifier     # replays every new finding: confirmed, duplicate or rejected, each with a reason
basset review           # you: [a]pprove for the fixer, [r]eject with a reason, [s]kip
basset stats
```

## 5. Fix

The fixer works in a git repository. For the demo, build a throwaway copy of the demo app with a bare `origin`
(the planted-bug comments and answer key are left out):

```sh
bun fixtures/fixer-repo/build.ts .basset/fixer-repo
```

`examples/basset.yaml` points `repo.path` at it. Opening a pull request needs a real GitHub remote, so for the demo
replace the default `pr_command` with one that only prints:

```yaml
repo:
  pr_command: echo https://example.test/pull/{branch}
```

```sh
basset run fixer
git -C .basset/fixer-repo/origin.git log --oneline main..basset/fix-1   # the pushed fix
```

The fixer takes the oldest approved finding, writes a test that fails first, fixes it, runs the test command and
commits. Then the runner reruns the test command, pushes `basset/fix-<id>` and runs `pr_command`
(`gh pr create --draft ...` by default) with its own credentials. A finding that is ambiguous or a product call
(try the annual-price-with-no-discount case on `/billing/plans`) ends `refused` with the fixer's reason.

## 6. Your own app

Copy `examples/basset.yaml` next to your project as `basset.yaml` and change:

- `target`: `base_url`, a dozen `start_urls`, `allowed_origins` (include the inbox), `inbox_url`, and
  `test_recipients` (the only addresses agents may make the app message);
- `repo`: `path`, `test_command`, and `setup_command` (for example `bun install` or `npm ci`; it runs in each fresh
  worktree);
- `roles`: harness, model, schedule, daily cap, and the harness's permission flags in `args`.

Use a test environment and test accounts. Then `basset login`, `basset smoke claude`, one `basset run hunter`, and
schedule it: [scheduling.md](scheduling.md). Read [security.md](security.md) first.
