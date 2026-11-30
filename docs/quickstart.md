# Quick start: the demo app in under 15 minutes

This walks through Basset against `fixtures/demo-app`: a small Next.js app with planted bugs, decoys and a mail flow. Every step lists its rough time on a laptop with a warm package cache. Steps 1–6 need no model and no login. Step 7 needs a signed-in harness CLI.

## 0. Prerequisites (check: 1 min)

- Bun 1.4 or later (`bun --version`)
- Git
- Docker, for Mailpit. It is optional: without it, skip the notification parts.
- For step 7 only: one harness CLI signed in with its own login, such as `claude auth login`. Basset never uses API keys.

## 1. Install (2 min)

```sh
git clone <this repository> basset && cd basset
bun install
bunx playwright install chromium        # the browser Basset drives
```

## 2. Start the demo app and Mailpit (2 min)

```sh
docker run -d --name mailpit -p 1025:1025 -p 8025:8025 axllent/mailpit:v1.33.1
cd fixtures/demo-app && bun run build && \
  DEMO_TEST_ENDPOINTS=1 SMTP_URL=smtp://localhost:1025 SMS_WEBHOOK_URL=http://127.0.0.1:4318/sms bun run start &
cd ../..
```

Open http://localhost:3100. The test accounts are `member@sink.test` / `demo-member` and `admin@sink.test` / `demo-admin`. They are fixture values, not real credentials.

## 3. Configure (1 min)

```sh
cp examples/.env.example .env && set -a && . ./.env && set +a
bun run basset --config examples/basset.yaml doctor
```

`doctor` checks the config, database, plugins, harness CLIs, Docker and sinks. Without a signed-in CLI, the harness lines fail. That is expected until step 7.

## 4. Discover the site (2 min, no model)

```sh
bun run basset --config examples/basset.yaml init --no-scout --no-explore --runner local
bun run basset --config examples/basset.yaml map list
```

`--no-scout` works here because `examples/basset.yaml` configures `auth-form-login`. Discovery builds routes from the seeds, the pinned flows and the sitemap.

## 5. Find bugs without a model (3 min)

```sh
bun run basset --config examples/basset.yaml run probe.timing --wait --runner local     # double submit, slow network, back/refresh, two tabs
bun run basset --config examples/basset.yaml run crawl.notify --wait --runner local     # every email and SMS check (needs Mailpit)
bun run basset --config examples/basset.yaml jobs
```

The probes and the notification checks are deterministic code. They find the planted double-submit, slow-network, back/refresh and two-tab bugs, and the planted email and SMS bugs (raw `{{first_name}}`, duplicate receipt, broken reset link, and so on).

## 6. Look at what was found (1 min)

```sh
bun run basset --config examples/basset.yaml ui          # http://127.0.0.1:4317
bun run basset --config examples/basset.yaml metrics
```

Findings become tickets only after `classify` confirms them (step 7).

## 7. With a model (3 min plus model time)

```sh
bun run basset --config examples/basset.yaml scout --runner local      # learn login, readiness, notifications; verified facts go live
bun run basset --config examples/basset.yaml run crawl.ui --wait --runner local
bun run basset --config examples/basset.yaml tick --runner local       # classify: replays, dedupe, tickets
bun run basset --config examples/basset.yaml triage                    # Gate 1
```

With Docker images built (`docker/*.Dockerfile`), drop `--runner local` and every agent runs in its own sandbox. `basset daemon` runs everything on its schedule.

## Next

- [config.md](config.md) and [config-reference.md](config-reference.md): every setting.
- [harness.md](harness.md): signing in each CLI (claude, codex, opencode, gemini), and conformance.
- [plugins.md](plugins.md): writing your own tracker, notifier, auth or route source.
- [security.md](security.md): what each agent can and cannot reach.
- Logging in to your own app through SSO with an MFA push: set `target.session.reuse: true` and `login_timeout_s: 120` (see the commented block in `examples/basset.yaml`), run `basset auth login` and approve the push. Keep `.basset/` (or at least `.basset/sessions/`) in your `.gitignore`: saved sessions are live logins.
