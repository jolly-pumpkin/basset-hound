# Quick start: the demo app in under 15 minutes

This walks through Basset against `fixtures/demo-app`: a small Next.js app with planted bugs, decoys and a mail flow. Every step lists its rough time on a laptop with a warm package cache. Steps 1–6 need no model and no login. Step 7 needs a signed-in harness CLI.

## 0. Prerequisites (check: 1 min)

- Bun 1.4 or later (`bun --version`)
- Git
- Docker is optional. With it, agents run in per-role sandboxes and Mailpit catches the demo's mail. Without it, every command below takes `--runner local` (agents run unsandboxed on this machine, which is fine for the demo app and never for a real target), and you skip the notification parts.
- For step 7 only: one harness CLI signed in with its own login, such as `claude auth login`. Basset never uses API keys. `examples/basset.yaml` uses Claude Code for every role.

## 1. Install (2 min)

```sh
git clone <this repository> basset && cd basset
bun install
bunx playwright install chromium        # the browser Basset drives
```

## 2. Start the demo app (and Mailpit, with Docker) (2 min)

```sh
docker run -d --name mailpit -p 1025:1025 -p 8025:8025 axllent/mailpit:v1.33.1    # skip without Docker
cd fixtures/demo-app && bun run build && \
  DEMO_TEST_ENDPOINTS=1 SMTP_URL=smtp://localhost:1025 SMS_WEBHOOK_URL=http://127.0.0.1:4318/sms bun run start &
cd ../..
```

Open http://localhost:3100. The test accounts are `member@sink.test` / `demo-member` and `admin@sink.test` / `demo-admin`. They are fixture values, not real credentials.

## 3. Configure (1 min)

The commands below use the local runner. With Docker, build the sandbox images once (`bun run basset --config examples/basset.yaml sandbox build`, about 10 minutes) and leave out `--runner local` everywhere.

```sh
cp examples/.env.example .env && set -a && . ./.env && set +a
bun run basset --config examples/basset.yaml --runner local doctor
```

`doctor` prints the runner first, then checks the config, plugins, harness CLIs, Docker (skipped with `--runner local`) and sinks. Every warning and failure has a `fix:` line under it. Without a signed-in CLI the harness line fails, which is expected until step 7; without Mailpit the email sink line warns. `doctor` never creates `basset.db`: step 4 does.

## 4. Discover the site (2 min, no model)

```sh
bun run basset --config examples/basset.yaml --runner local init --no-scout --no-explore
bun run basset --config examples/basset.yaml --runner local map list
```

`--no-scout` works here because `examples/basset.yaml` configures `auth-form-login`. Discovery builds routes from the seeds, the pinned flows and the sitemap.

## 5. Find bugs without a model (3 min)

```sh
bun run basset --config examples/basset.yaml --runner local run probe.timing --wait     # double submit, slow network, back/refresh, two tabs
bun run basset --config examples/basset.yaml --runner local run crawl.notify --wait     # every email and SMS check (needs Mailpit)
bun run basset --config examples/basset.yaml --runner local jobs
```

The probes and the notification checks are deterministic code. They find the planted double-submit, slow-network, back/refresh and two-tab bugs, and the planted email and SMS bugs (raw `{{first_name}}`, duplicate receipt, broken reset link, and so on).

If a job fails (Mailpit not running, say), it waits five minutes and retries; `jobs` shows it as `retrying <time>`. Running the same `run` again tells you so instead of waiting on the old error: add `--now` to run it again at once, or `--new` to start a fresh one. `jobs retry <id>` and `jobs cancel <id>` do the same by id.

## 6. Look at what was found (1 min)

```sh
bun run basset --config examples/basset.yaml --runner local ui          # http://127.0.0.1:4317
bun run basset --config examples/basset.yaml --runner local metrics
```

The UI lists tickets, and findings become tickets only after `classify` confirms them (step 7), so the board is empty until then. Until a findings view lands, `jobs` and `inspect job <id>` show each run and its evidence.

## 7. With a model (3 min plus model time)

```sh
bun run basset --config examples/basset.yaml --runner local scout                # learn login, readiness, notifications; verified facts go live
bun run basset --config examples/basset.yaml --runner local run crawl.ui --wait
bun run basset --config examples/basset.yaml --runner local tick                 # classify: replays, dedupe, tickets
bun run basset --config examples/basset.yaml --runner local triage               # Gate 1
```

With Docker and the images built (`sandbox build`), drop `--runner local` and every agent runs in its own sandbox. `basset daemon` runs everything on its schedule. To try the fixer, uncomment `fix:` and `code_host:` in `examples/basset.yaml` and set the `GITHUB_APP_*` variables (see [config.md](config.md), "Fixer").

## Next

- [config.md](config.md) and [config-reference.md](config-reference.md): every setting.
- [harness.md](harness.md): signing in each CLI (claude, codex, opencode, gemini), and conformance.
- [plugins.md](plugins.md): writing your own tracker, notifier, auth or route source.
- [security.md](security.md): what each agent can and cannot reach.
- Logging in to your own app through SSO with an MFA push: set `target.session.reuse: true` and `login_timeout_s: 120` (see the commented block in `examples/basset.yaml`), run `basset auth login` and approve the push. Keep `.basset/` (or at least `.basset/sessions/`) in your `.gitignore`: saved sessions are live logins.
