# Scheduling

Each loop is one command: `basset run hunter`, `basset run verifier`, `basset run fixer`. Start them from cron,
launchd, a CI schedule, or `basset loop`. The roles never call each other; they only change finding status in
`basset.db`, so any mix of schedules works.

Every run is safe to start at any time:

- **Lock.** A run takes `<state_dir>/locks/<role>.lock`. If the last run of that role is still going, the new one
  exits at once (`skipped: locked`). A lock left by a crashed run (its pid is gone) is taken over.
- **Daily cap.** `roles.<role>.daily_cap` (defaults: hunter 4, verifier 48, fixer 8) limits runs per role per local
  day. Over the cap, a run exits at once (`skipped: daily cap reached`).
- **Nothing to do.** The verifier exits when nothing is `new`; the fixer exits when nothing is `approved`. Skipped
  runs start no agent and do not count toward the cap.
- **One browser profile.** The agents use your harness's browser tool. Chromium lets one process at a time use a
  persistent profile, so if the hunter and verifier can overlap and share Playwright MCP's `--user-data-dir`, the
  second one fails to open the browser and reports `blocked`. Stagger the schedules, or run Playwright MCP with
  `--isolated --storage-state <file>` (each run starts from the saved sign-in in its own browser).
- **Timeout.** `roles.<role>.timeout_minutes` (default 30) kills a harness that runs too long.
- **Webhook.** With `webhook:` set, every finished run POSTs `{"text": "basset hunter ok: <summary> [#12]"}`
  (Slack incoming webhooks accept this as is).

## cron (Linux, macOS)

`crontab -e`, with your project directory and the `PATH` that has `bun`, `basset` and your harness CLI
(`claude`, `codex`, ...):

```cron
PATH=/home/me/.bun/bin:/usr/local/bin:/usr/bin:/bin
BASSET_CONFIG=/home/me/myapp/basset.yaml

0 9,15 * * *   basset run hunter   >> /home/me/myapp/.basset/cron.log 2>&1
*/30 * * * *   basset run verifier >> /home/me/myapp/.basset/cron.log 2>&1
0 * * * *      basset run fixer    >> /home/me/myapp/.basset/cron.log 2>&1
```

If `basset` is not on your `PATH`, use `bun /path/to/basset-hound/packages/basset/src/bin.ts` instead.

## launchd (macOS)

One agent per role in `~/Library/LaunchAgents/`. The hunter at 09:00 and 15:00:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.basset.hunter</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/me/.bun/bin/basset</string><string>run</string><string>hunter</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>BASSET_CONFIG</key><string>/Users/me/myapp/basset.yaml</string>
    <key>PATH</key><string>/Users/me/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Hour</key><integer>15</integer><key>Minute</key><integer>0</integer></dict>
  </array>
  <key>StandardOutPath</key><string>/Users/me/myapp/.basset/launchd.log</string>
  <key>StandardErrorPath</key><string>/Users/me/myapp/.basset/launchd.log</string>
</dict>
</plist>
```

For the verifier and the fixer, copy it with `Label` `dev.basset.verifier` / `dev.basset.fixer`, `run verifier` /
`run fixer`, and replace `StartCalendarInterval` with `<key>StartInterval</key><integer>1800</integer>` (every 30
minutes) or `<integer>3600</integer>` (hourly). Load each with
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.basset.hunter.plist`.

## basset loop

Without cron or launchd, keep one process running:

```sh
basset loop                 # all roles that have a harness, each on roles.<role>.schedule
basset loop hunter verifier # only these
```

It starts `basset run <role>` as a child process at each scheduled time (cron syntax, local time; a sixth leading
field means seconds), so the lock, cap and webhook behave exactly as above. Stop it with Ctrl-C; a run in
progress finishes on its own.
