// basset doctor: check config, db, plugins, harness CLIs present and authenticated, Docker, sink
// reachability and allowlists (technical design, "CLI"). Each check is ok, warn or fail.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HarnessRegistry } from '@basset/harness';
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

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface Check { name: string; status: CheckStatus; detail: string }

export interface DoctorDeps {
  config: BassetConfig;
  db: Db;
  baseDir: string;
  harnesses: HarnessRegistry;
  docker?: string;
}

export async function doctor(d: DoctorDeps): Promise<Check[]> {
  const out: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => out.push({ name, status, detail });
  const { config } = d;

  add('config', 'ok', `valid (deployment ${config.name})`);
  try {
    add('db', 'ok', `${d.db.path} (migrations ${d.db.appliedVersions().join(', ')})`);
  } catch (e) { add('db', 'fail', (e as Error).message); }

  // Plugins: each configured implementation must load and accept its options.
  const plugins = new PluginRegistry(config, { db: d.db, baseDir: d.baseDir });
  try {
    await plugins.loadAll();
    add('plugins', 'ok', plugins.loaded.map((p) => `${p.name} (api v${p.apiVersion})`).join(', ') || 'none');
  } catch (e) { add('plugins', 'fail', (e as Error).message); }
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
    if (!plugins.has(kind, id)) { add(name, 'fail', 'no installed plugin provides it'); continue; }
    try { await plugins.create(kind, id, opts); add(name, 'ok', 'loads with the configured options'); } catch (e) {
      add(name, 'fail', (e as Error).message);
    }
  }
  // A personal access token does not expire per job; a GitHub App mints one per job (design addendum 22).
  if (config.code_host?.plugin === 'codehost-github' && config.code_host.options.token) {
    add('code host token', 'warn', 'codehost-github uses a long-lived token; prefer the GitHub App mode (app_id, private_key, installation_id), which mints a short-lived token per job');
  }
  if (config.fix && !config.code_host) add('fix', 'fail', 'fix is configured but code_host is not');

  // Harness CLIs used by any role.
  const used = new Set([config.harness.default, ...Object.values(config.harness.roles).map((r) => r?.harness).filter(Boolean) as string[]]);
  if (config.review_pr.enabled && config.review_pr.harness) used.add(config.review_pr.harness);
  for (const h of used) {
    let adapter;
    try { adapter = d.harnesses.get(h); } catch (e) { add(`harness ${h}`, 'fail', (e as Error).message); continue; }
    const r = await adapter.health();
    add(`harness ${h}`, r.ok ? 'ok' : 'fail', [r.version, r.detail].filter(Boolean).join(': ') || (r.ok ? 'ok' : 'unhealthy'));
    // A harness version change since the scout's capability probe queues scout.refresh (guard).
    const known = new Facts(d.db).activeOne('capability', null, `harness:${h}`);
    const before = known ? (parseFactValue<{ value?: { version?: string | null } }>(known).value?.version ?? null) : null;
    if (r.ok && before && r.version && before !== r.version) {
      d.db.repos.settings.set(REFRESH_WANTED, { reason: `harness ${h} changed from ${before} to ${r.version}`, at: new Date().toISOString() });
      add(`harness ${h} version`, 'warn', `changed from ${before} to ${r.version}; guard will queue scout.refresh`);
    }
  }

  // Docker: the daemon answers, and the role images exist.
  const docker = d.docker ?? 'docker';
  try {
    const { stdout } = await run(docker, ['version', '--format', '{{.Server.Version}}'], { timeout: 15_000 });
    add('docker', 'ok', `server ${stdout.trim()}`);
    const prefix = config.sandbox.image_prefix;
    const images = ['crawl', 'classify', 'fix', 'verify', 'egress-proxy'];
    const missing: string[] = [];
    for (const i of images) {
      try { await run(docker, ['image', 'inspect', `${prefix}/${i}`], { timeout: 15_000 }); } catch { missing.push(`${prefix}/${i}`); }
    }
    add('sandbox images', missing.length ? 'warn' : 'ok',
      missing.length ? `missing ${missing.join(', ')} (build them from docker/*.Dockerfile)` : images.map((i) => `${prefix}/${i}`).join(', '));
  } catch (e) {
    add('docker', 'fail', `Docker daemon not reachable: ${(e as Error).message.split('\n')[0]}`);
  }

  // Sinks: reachable, and the built-in SMS webhook can listen (or a daemon already does).
  if (!config.notifications.enabled) add('sinks', 'ok', 'notifications disabled');
  else {
    const n = config.notifications;
    for (const [channel, id] of [['email', n.sink.email], ['sms', n.sink.sms]] as const) {
      const name = `sink ${channel}`;
      if (!id) { add(name, n.flows.some((f) => f.expect.some((e) => e.channel === channel)) ? 'fail' : 'ok', 'not configured'); continue; }
      if (id === SMS_SINK) { add(name, ...await smsWebhookStatus(n.sms_webhook)); continue; }
      if (!plugins.has('messageSink', id)) { add(name, 'fail', `no installed plugin provides ${id}`); continue; }
      try {
        const sink = await plugins.create('messageSink', id, n.sink_options[id] ?? {}) as MessageSink & { info?: () => Promise<{ version: string }> };
        if (sink.info) add(name, 'ok', `${id} reachable (${(await sink.info()).version})`);
        else { await sink.list({ since: new Date(), channel }); add(name, 'ok', `${id} reachable`); }
      } catch (e) { add(name, 'fail', `${id} not reachable: ${(e as Error).message}`); }
    }
  }

  // Allowlists.
  const base = new URL(config.target.base_url);
  add('allowlist', config.target.allowed_hosts.includes(base.host) ? 'ok' : 'fail',
    config.target.allowed_hosts.includes(base.host)
      ? `allowed_hosts: ${config.target.allowed_hosts.join(', ')}`
      : `target.base_url host ${base.host} is not in target.allowed_hosts`);
  const isProd = config.production_hosts.some((h) => h === base.host || h === base.hostname);
  add('production guard', isProd && !config.allow_production ? 'fail' : isProd ? 'warn' : 'ok',
    isProd ? `${base.host} is a production host${config.allow_production ? ' (allow_production: read-only flows only)' : ''}` : 'target is not a production host');
  const deny = config.target.denylist;
  add('denylist', deny.selectors.length ? 'ok' : 'warn',
    `${deny.selectors.length} selector(s), ${deny.routes.length} route(s)${deny.selectors.length ? '' : '; no destructive controls denied'}`);
  if (config.notifications.enabled) {
    const sa = config.notifications.sink_allowlist;
    const n = sa.email_domains.length + sa.phone_numbers.length;
    add('recipient allowlist', n ? 'ok' : 'fail', n ? `${sa.email_domains.join(', ')} ${sa.phone_numbers.join(', ')}`.trim() : 'sink_allowlist is empty');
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
