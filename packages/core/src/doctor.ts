// basset doctor: check config, db, plugins, harness CLIs present and authenticated, Docker, sink
// reachability and allowlists (technical design, "CLI"). Each check is ok, warn or fail.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dockerErrorLine, type HarnessRegistry } from '@basset/harness';
import type { MessageSink, PluginKind } from '@basset/plugin-api';
import { createServer } from 'node:net';
import { SMS_SINK } from './sms-webhook.ts';
import type { BassetConfig } from './config/schema.ts';
import type { Db } from './db/index.ts';
import { PluginRegistry } from './plugins.ts';
import { authRef } from './scout/recipe.ts';
import { Facts, parseFactValue } from './facts.ts';
import { REFRESH_WANTED } from './scout/triggers.ts';

const run = promisify(execFile);

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';
/** One doctor line. Every warn and fail carries a `fix`: what to do about it. */
export interface Check { name: string; status: CheckStatus; detail: string; fix?: string }

export const SANDBOX_IMAGES = ['crawl', 'classify', 'fix', 'verify', 'egress-proxy'] as const;

export interface DoctorDeps {
  config: BassetConfig;
  /** A scratch database for loading plugins (doctor never creates or writes basset.db). */
  db: Db;
  /** basset.db opened read-only, or null when it does not exist yet. */
  stateDb?: Db | null;
  baseDir: string;
  harnesses: HarnessRegistry;
  /** Where agent roles run; with local, the Docker checks are skipped. */
  runner?: 'docker' | 'local';
  docker?: string;
}

export async function doctor(d: DoctorDeps): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string, fix?: string) =>
    out.push({ name, status, detail, ...(fix && (status === 'warn' || status === 'fail') ? { fix } : {}) });
  const { config } = d;
  const runner = d.runner ?? config.sandbox.runner;
  const stateDb = d.stateDb === undefined ? d.db : d.stateDb;

  add('runner', runner === 'local' ? 'warn' : 'ok',
    runner === 'local' ? 'local (agents run unsandboxed on this machine)' : 'docker (per-role sandboxes)',
    'fine for the demo app; build the images (basset sandbox build) and drop --runner local before pointing Basset at a real target');
  add('config', 'ok', `valid (deployment ${config.name})`);
  if (!stateDb) add('db', 'ok', 'not created yet (init creates it)');
  else {
    try {
      add('db', 'ok', `${stateDb.path} (migrations ${stateDb.appliedVersions().join(', ') || 'none'})`);
    } catch (e) { add('db', 'fail', (e as Error).message, `check that ${config.db} is a readable SQLite file, or move it away and run basset init`); }
  }

  // Plugins: each configured implementation must load and accept its options.
  const plugins = new PluginRegistry(config, { db: d.db, baseDir: d.baseDir });
  try {
    await plugins.loadAll();
    add('plugins', 'ok', plugins.loaded.map((p) => `${p.name} (api v${p.apiVersion})`).join(', ') || 'none');
  } catch (e) { add('plugins', 'fail', (e as Error).message, 'check the plugins list in basset.yaml and that each package is installed (bun install)'); }
  const wanted: [PluginKind, string, Record<string, unknown>][] = [
    ['auth', authRef(config).plugin, authRef(config).options],
    ['evidence', config.evidence.plugin, config.evidence.options],
    ['notifier', config.notifier.plugin, config.notifier.options],
  ];
  if (config.code_host) wanted.push(['codeHost', config.code_host.plugin, config.code_host.options]);
  if (config.board.tracker !== 'tracker-local') wanted.push(['tracker', config.board.tracker, config.board.tracker_options]);
  for (const ref of config.discovery.route_sources) wanted.push(['routeSource', typeof ref === 'string' ? ref : ref.plugin, typeof ref === 'string' ? {} : ref.options]);
  for (const [kind, id, opts] of wanted) {
    const name = `plugin ${kind} ${id}`;
    if (!plugins.has(kind, id)) { add(name, 'fail', 'no installed plugin provides it', `install the package that provides ${id} and list it under plugins, or pick a built-in one (docs/plugins.md)`); continue; }
    try { await plugins.create(kind, id, opts); add(name, 'ok', 'loads with the configured options'); } catch (e) {
      add(name, 'fail', (e as Error).message, `fix the options for ${id} in basset.yaml (docs/config.md)`);
    }
  }
  // A personal access token does not expire per job; a GitHub App mints one per job.
  if (config.code_host?.plugin === 'codehost-github' && config.code_host.options.token) {
    add('code host token', 'warn', 'codehost-github uses a long-lived token',
      'switch code_host.options to the GitHub App mode (app_id, private_key, installation_id), which mints a short-lived token per job');
  }
  if (config.fix && !config.code_host) add('fix', 'fail', 'fix is configured but code_host is not', 'add a code_host section, or comment out fix until you set up the fixer');

  // Harness CLIs used by any role (harness.default, harness.roles, review_pr.harness); others are not checked.
  const used = new Set([config.harness.default, ...Object.values(config.harness.roles).map((r) => r?.harness).filter(Boolean) as string[]]);
  if (config.review_pr.enabled && config.review_pr.harness) used.add(config.review_pr.harness);
  for (const h of used) {
    let adapter;
    try { adapter = d.harnesses.get(h); } catch (e) {
      add(`harness ${h}`, 'fail', (e as Error).message, `use a registered harness (claude-code, codex, opencode, gemini) in harness.default / harness.roles`);
      continue;
    }
    const r = await adapter.health();
    add(`harness ${h}`, r.ok ? 'ok' : 'fail', [r.version, r.detail].filter(Boolean).join(': ') || (r.ok ? 'ok' : 'unhealthy'),
      `install the ${h} CLI and sign in to it (docs/harness.md), or move its roles to a harness you have`);
    // A harness version change since the scout's capability probe queues scout.refresh (guard).
    if (!stateDb) continue;
    const known = new Facts(stateDb).activeOne('capability', null, `harness:${h}`);
    const before = known ? (parseFactValue<{ value?: { version?: string | null } }>(known).value?.version ?? null) : null;
    if (r.ok && before && r.version && before !== r.version) {
      if (!stateDb.readonly) stateDb.repos.settings.set(REFRESH_WANTED, { reason: `harness ${h} changed from ${before} to ${r.version}`, at: new Date().toISOString() });
      add(`harness ${h} version`, 'warn', `changed from ${before} to ${r.version}`, 'run basset scout (or let guard queue scout.refresh) so the capability facts match the new version');
    }
  }

  // Docker: the daemon answers, and the role images exist. Not used by the local runner.
  const prefix = config.sandbox.image_prefix;
  if (runner === 'local') {
    add('docker', 'skip', 'not used with --runner local');
    add('sandbox images', 'skip', 'not used with --runner local');
  } else {
    const docker = d.docker ?? 'docker';
    try {
      const { stdout } = await run(docker, ['version', '--format', '{{.Server.Version}}'], { timeout: 15_000 });
      add('docker', 'ok', `server ${stdout.trim()}`);
      const missing: string[] = [];
      for (const i of SANDBOX_IMAGES) {
        try { await run(docker, ['image', 'inspect', `${prefix}/${i}`], { timeout: 15_000 }); } catch { missing.push(i); }
      }
      add('sandbox images', missing.length ? 'warn' : 'ok',
        missing.length ? `missing ${missing.map((m) => `${prefix}/${m}`).join(', ')}` : SANDBOX_IMAGES.map((i) => `${prefix}/${i}`).join(', '),
        `basset sandbox build${missing.length < SANDBOX_IMAGES.length ? ` --only ${missing.join(',')}` : ''}`);
    } catch (e) {
      add('docker', 'fail', `Docker daemon not reachable: ${dockerErrorLine(e)}`, 'start Docker, or run with --runner local (or sandbox.runner: local) to try Basset unsandboxed');
    }
  }

  // Sinks: reachable, and the built-in SMS webhook can listen (or a daemon already does).
  if (!config.notifications.enabled) add('sinks', 'ok', 'notifications disabled');
  else {
    const n = config.notifications;
    for (const [channel, id] of [['email', n.sink.email], ['sms', n.sink.sms]] as const) {
      const name = `sink ${channel}`;
      if (!id) {
        add(name, n.flows.some((f) => f.expect.some((e) => e.channel === channel)) ? 'fail' : 'ok', 'not configured',
          `set notifications.sink.${channel}, or remove the ${channel} expectations from notifications.flows`);
        continue;
      }
      if (id === SMS_SINK) {
        const [st, detail] = await smsWebhookStatus(n.sms_webhook);
        add(name, st, detail, `free port ${n.sms_webhook.port} or set notifications.sms_webhook.port`);
        continue;
      }
      if (!plugins.has('messageSink', id)) { add(name, 'fail', `no installed plugin provides ${id}`, `install the package that provides ${id} and list it under plugins`); continue; }
      try {
        const sink = await plugins.create('messageSink', id, n.sink_options[id] ?? {}) as MessageSink & { info?: () => Promise<{ version: string }> };
        if (sink.info) add(name, 'ok', `${id} reachable (${(await sink.info()).version})`);
        else { await sink.list({ since: new Date(), channel }); add(name, 'ok', `${id} reachable`); }
      } catch (e) {
        // A sink that is down is a service to start, not a broken config: crawl.notify fails until it answers.
        add(name, 'warn', `${id} not reachable: ${(e as Error).message}`,
          id === 'sink-mailpit' ? 'start Mailpit (docs/quickstart.md, step 2), or skip crawl.notify until it runs' : `start ${id} or check notifications.sink_options.${id}`);
      }
    }
  }

  // Allowlists.
  const base = new URL(config.target.base_url);
  add('allowlist', config.target.allowed_hosts.includes(base.host) ? 'ok' : 'fail',
    config.target.allowed_hosts.includes(base.host)
      ? `allowed_hosts: ${config.target.allowed_hosts.join(', ')}`
      : `target.base_url host ${base.host} is not in target.allowed_hosts`,
    `add '${base.host}' to target.allowed_hosts`);
  const isProd = config.production_hosts.some((h) => h === base.host || h === base.hostname);
  add('production guard', isProd && !config.allow_production ? 'fail' : isProd ? 'warn' : 'ok',
    isProd ? `${base.host} is a production host${config.allow_production ? ' (allow_production: read-only flows only)' : ''}` : 'target is not a production host',
    isProd && !config.allow_production ? 'point target.base_url at staging, or set allow_production: true for read-only flows (docs/security.md)' : 'keep only read-only flows on this target; prefer staging');
  const deny = config.target.denylist;
  add('denylist', deny.selectors.length ? 'ok' : 'warn',
    `${deny.selectors.length} selector(s), ${deny.routes.length} route(s)${deny.selectors.length ? '' : '; no destructive controls denied'}`,
    'add selectors for destructive controls (delete, pay, send) to target.denylist.selectors, or accept the proposals in basset map review');
  if (config.notifications.enabled) {
    const sa = config.notifications.sink_allowlist;
    const n = sa.email_domains.length + sa.phone_numbers.length;
    add('recipient allowlist', n ? 'ok' : 'fail', n ? `${sa.email_domains.join(', ')} ${sa.phone_numbers.join(', ')}`.trim() : 'sink_allowlist is empty',
      'add your sink\'s test domain to notifications.sink_allowlist.email_domains (or phone_numbers)');
  }
  return out;
}

/** The built-in SMS webhook: a daemon already serving it, or a free port to listen on. */
export async function smsWebhookStatus(w: { host: string; port: number }): Promise<['ok' | 'warn' | 'fail', string]> {
  const url = `http://${w.host}:${w.port}/sms`;
  const up = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
  if (up) return ['ok', `${SMS_SINK} answering on ${url}`];
  const free = await new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen(w.port, w.host, () => srv.close(() => resolve(true)));
  });
  return free ? ['ok', `${SMS_SINK} can listen on ${url} (it starts with the daemon or crawl.notify)`]
    : ['fail', `port ${w.port} on ${w.host} is taken by something that is not Basset's SMS webhook`];
}
