import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { FakeHarness, HarnessRegistry } from '@basset/harness';
import { Board, createContext, openDb, type ProbeOptions } from '@basset/core';
import { main, type Io } from '../src/index.ts';

const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const ENV = { T_USER: 'member', T_PASS: 'demo-pass', BASSET_LOG_LEVEL: 'silent' };

let dir: string;
let cfg: string;

// These tests run no real agent: the local runner keeps them independent of a Docker daemon.
function rawConfig(extra: Record<string, unknown> = {}) {
  return {
    version: 1, name: 'cli-test', db: './basset.db', sandbox: { runner: 'local' },
    target: {
      base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'],
      auth: { plugin: 'auth-form-login', options: {} },
      accounts: [{ id: 'member', role: 'member', username: '${T_USER}', password: '${T_PASS}' }],
    },
    ...extra,
  };
}

async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''; let err = '';
  const io: Io = { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } };
  Object.assign(process.env, ENV);
  const code = await main(['--config', cfg, '--as', 'tester', ...args], { io });
  return { code, out, err };
}

function seedTriageTicket(): string {
  const db = openDb(join(dir, 'basset.db'));
  const now = new Date().toISOString();
  db.run(`INSERT INTO jobs (id, kind, dedupe_key, state, not_before, created_by, created_at)
    VALUES ('J1', 'classify', 'seed:J1', 'done', :now, 'test', :now) ON CONFLICT DO NOTHING`, { now });
  db.run(`INSERT INTO runs (id, job_id, role, started_at) VALUES ('R1', 'J1', 'crawl_ui', :now) ON CONFLICT DO NOTHING`, { now });
  const fid = `F${Math.random().toString(36).slice(2)}`;
  db.run(`INSERT INTO findings (id, run_id, surface, source, kind, title, observed, repro_steps, evidence_ids, created_at)
    VALUES (:fid, 'R1', 'ui', 'ai', 'contradiction', 'Saved but reverts', 'reverted', '[]', '["e1"]', :now)`, { fid, now });
  const board = new Board(db);
  const t = board.create({ title: 'Saved but reverts', surface: 'ui', primaryFindingId: fid }, 'job:J1');
  board.transition(t.id, 'triage', 'job:J1');
  db.run("UPDATE findings SET confidence_label = 'confirmed', ticket_id = :t WHERE id = :fid", { t: t.id, fid });   // as classify does
  db.close();
  return t.id;
}

describe('basset CLI', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'basset-cli-'));
    cfg = join(dir, 'basset.yaml');
    writeFileSync(cfg, stringify(rawConfig()));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('config schema prints JSON Schema without needing a config', async () => {
    const r = await cli('config', 'schema');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ type: 'object', additionalProperties: false });
  });

  it('exits 2 on an invalid config', async () => {
    const bad = join(dir, 'bad.yaml');
    writeFileSync(bad, stringify({ ...rawConfig(), surprise: 1 }));
    let err = '';
    const code = await main(['--config', bad, 'init'], { io: { out: () => {}, err: (s) => { err += s; } } });
    expect(code).toBe(2);
    expect(err).toMatch(/unknown key\(s\) 'surprise'/);
  });

  it('init creates the database', async () => {
    const r = await cli('init', '--no-explore', '--no-scout', '--no-review');
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/migrations 1, 2/);
  });

  it('run --wait exits 0 on done and 4 on failure; unknown kinds exit 1', async () => {
    expect((await cli('run', 'echo', '--wait', '--param', 'message=hi')).code).toBe(0);
    const failed = await cli('run', 'echo', '--wait', '--subject', 'f', '--param', 'outcome=failed');
    expect(failed.code).toBe(4);
    expect(failed.err).toMatch(/echo run ended failed/);
    expect((await cli('run', 'nope')).code).toBe(1);
  });

  it('jobs and inspect show the queue', async () => {
    const r = await cli('--json', 'jobs', '--kind', 'echo', '--state', 'done');
    const jobs = JSON.parse(r.out) as { id: string }[];
    expect(jobs.length).toBeGreaterThan(0);
    const i = await cli('inspect', 'job', jobs[0]!.id);
    expect(JSON.parse(i.out).runs[0]).toMatchObject({ role: 'echo', outcome: 'done' });
    expect((await cli('inspect', 'job', 'missing')).code).toBe(1);
  });

  it('prs lists fixer PRs with their verification status', async () => {
    const tid = seedTriageTicket();
    const db = openDb(join(dir, 'basset.db'));
    db.run(`INSERT INTO prs (id, ticket_id, repo, branch, number, url, state, base_sha, head_sha, created_at)
      VALUES ('P1', :t, 'example-org/demo', 'basset/x', 7, 'https://github.com/example-org/demo/pull/7', 'verifying', 'b', 'h', :now)`,
    { t: tid, now: new Date().toISOString() });
    db.repos.verifications.insert({ prId: 'P1', headSha: 'h', check: 'suite', passed: true, detail: null });
    db.repos.verifications.insert({ prId: 'P1', headSha: 'h', check: 'fail_first', passed: false, detail: 'base passes' });
    db.close();
    const rows = JSON.parse((await cli('--json', 'prs', '--state', 'verifying')).out) as { id: string; verification: string }[];
    expect(rows).toEqual([expect.objectContaining({ id: 'P1', verification: 'failed: fail_first' })]);
    expect(JSON.parse((await cli('inspect', 'pr', 'P1')).out).verifications).toHaveLength(2);
  });

  it('pause and resume a kind', async () => {
    expect((await cli('pause', 'echo')).code).toBe(0);
    expect((await cli('run', 'echo', '--wait')).code).toBe(3);
    expect((await cli('pause', 'visual')).out).toMatch(/mode:visual/);
    expect((await cli('pause', 'bogus')).code).toBe(1);
    expect((await cli('resume', 'echo')).code).toBe(0);
    expect((await cli('resume')).out).toMatch(/resumed/);
    expect((await cli('run', 'echo', '--wait', '--subject', 'after-resume')).code).toBe(0);
  });

  it('kill cancels queued work and refuses new jobs until resume', async () => {
    await cli('run', 'echo', '--subject', 'queued-1');
    const k = await cli('--json', 'kill');
    expect(JSON.parse(k.out).cancelled).toBeGreaterThanOrEqual(1);   // includes the failed job awaiting retry
    expect((await cli('run', 'echo', '--subject', 'x')).code).toBe(3);
    await cli('resume');
    expect((await cli('run', 'echo', '--wait', '--subject', 'y')).code).toBe(0);
  });

  it('ticket approve records a verdict and an event as human:<as>', async () => {
    const id = seedTriageTicket();
    expect((await cli('ticket', id, 'reject')).code).toBe(1);          // needs --reason
    const r = await cli('ticket', id, 'approve');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/-> ready_to_fix/);
    const i = JSON.parse((await cli('inspect', 'ticket', id)).out);
    expect(i.events.at(-1)).toMatchObject({ from_state: 'triage', to_state: 'ready_to_fix', actor: 'human:tester' });
    expect(i.verdicts[0]).toMatchObject({ verdict: 'accepted', decided_by: 'human:tester' });
    expect((await cli('ticket', id, 'approve')).code).toBe(1);          // not in triage any more
  });

  it('tick drains the queue', async () => {
    await cli('run', 'echo', '--subject', 'tick-1');
    const r = await cli('--json', 'tick', '--max-seconds', '10');
    expect(r.code).toBe(0);
    const left = JSON.parse((await cli('--json', 'jobs', '--state', 'queued')).out);
    expect(left).toEqual([]);
  });

  it('daemon runs jobs, run --wait follows it, SIGTERM drains and releases the lock', async () => {
    const d = spawn(process.execPath, [BIN, '--config', cfg, 'daemon'], {
      env: { ...process.env, ...ENV, BASSET_LOG_LEVEL: 'warn' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let derr = '';
    d.stderr.on('data', (c) => (derr += c));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`daemon did not start: ${derr}`)), 15_000);
      d.stderr.on('data', () => { if (derr.includes('daemon running')) { clearTimeout(t); resolve(); } });
    });
    expect((await cli('daemon')).code).toBe(1);                        // second daemon refused
    const r = await cli('run', 'echo', '--wait', '--subject', 'via-daemon', '--param', 'delay_ms=300');
    expect(r.code, r.err + derr).toBe(0);
    expect(r.err, r.err).toMatch(/running|queued/);
    d.kill('SIGTERM');
    const code = await new Promise<number | null>((resolve) => d.on('exit', resolve));
    expect(code).toBe(0);
    const db = openDb(join(dir, 'basset.db'));
    expect(db.repos.settings.get('daemon_lock')).toBeNull();
    db.close();
  }, 40_000);

  it('prompts render prints the prompt split into instructions and input, with its hash', async () => {
    const r = await cli('prompts', 'render', 'explore');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/# hash: [0-9a-f]{64}/);
    expect(r.out).toContain('## AGENTS.md / CLAUDE.md / GEMINI.md');
    expect(r.out).toContain('<job>{{job_json}}</job>');
    expect(r.out).not.toMatch(/\{\{job_json\}\}<\/job>\s+#/);
    const j = await cli('--json', 'prompts', 'render', 'crawl_ui', '--mode', 'visual');
    expect(JSON.parse(j.out)).toMatchObject({ role: 'crawl_ui', hash: expect.any(String) });
    expect((await cli('prompts', 'render', 'nope')).code).toBe(1);
  });

  it('doctor reports each check and fails on a failed check', async () => {
    const r = await cli('--json', 'doctor');
    const checks = JSON.parse(r.out) as { name: string; status: string }[];
    expect(checks.find((c) => c.name === 'config')?.status).toBe('ok');
    expect(checks.find((c) => c.name === 'plugin auth auth-form-login')?.status).toBe('ok');
    expect(checks.find((c) => c.name === 'allowlist')?.status).toBe('ok');
    expect(checks.some((c) => c.name === 'harness claude-code')).toBe(true);
    expect(r.code).toBe(checks.some((c) => c.status === 'fail') ? 1 : 0);
  }, 60_000);

  it('harness test refuses unknown cases and runners', async () => {
    expect((await cli('harness', 'test', 'claude-code', '--cases', 'H99')).err).toMatch(/Unknown case\(s\): H99/);
    expect((await cli('harness', 'test', 'claude-code', '--runner', 'vm')).code).toBe(1);
  });

  it('map review walks routes and denylist proposals, and map list shows them', async () => {
    const db = openDb(join(dir, 'basset.db'));
    const { route } = db.repos.routes.upsert({ template: '/billing', source: 'explore', tasks: ['Change plan', 'Download invoice'] });
    db.repos.routes.upsert({ template: '/help', source: 'seed' });
    db.repos.denylist.propose({ kind: 'selector', pattern: 'a[href="/billing/cancel"]', source: 'explore:/billing:destructive' });
    db.repos.denylist.propose({ kind: 'selector', pattern: 'button.export', source: 'explore:/reports:external_message' });
    db.close();
    const answers = ['s', 'p', '2', 'Update billing email', 'x', '', 'y', 'n'];   // '/' (from init) is skipped
    let out = ''; let err = '';
    Object.assign(process.env, ENV);
    const code = await main(['--config', cfg, '--as', 'tester', 'map', 'review'], {
      io: { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } },
      prompt: async () => answers.shift() ?? 'q',
    });
    expect(code, err).toBe(0);
    expect(out).toMatch(/reviewed 2 route\(s\); 1 denylist entry activated, 1 rejected/);
    const db2 = openDb(join(dir, 'basset.db'));
    const billing = db2.repos.routes.get(route.id)!;
    expect(billing.status).toBe('pinned');
    expect(JSON.parse(billing.tasks)).toEqual(['Change plan', 'Update billing email']);
    expect(billing.reviewed_at).not.toBeNull();
    expect(db2.repos.routes.byTemplate('/help')!.status).toBe('excluded');
    expect(db2.repos.denylist.list({ status: 'active' }).map((d) => d.pattern)).toEqual(['a[href="/billing/cancel"]']);
    db2.close();
    const list = await cli('--json', 'map', 'list', '--status', 'pinned');
    expect(JSON.parse(list.out).map((r: { path_template: string }) => r.path_template)).toContain('/billing');
  });

  it('triage walks tickets in triage and records verdicts with reasons', async () => {
    const db = openDb(join(dir, 'basset.db'));
    db.run("UPDATE tickets SET state = 'archived' WHERE state = 'triage'");   // only this test's tickets
    db.close();
    const a = seedTriageTicket(); const b = seedTriageTicket(); const c = seedTriageTicket();
    // a: reject (asks again until a reason is given); b: duplicate of a; c: approve.
    const answers = ['r', '', 'intended behavior', 'd', a, '', 'a', 'looks real'];
    let out = ''; let err = '';
    Object.assign(process.env, ENV);
    const code = await main(['--config', cfg, '--as', 'tester', 'triage'], {
      io: { out: (x) => { out += x + '\n'; }, err: (x) => { err += x + '\n'; } },
      prompt: async () => answers.shift() ?? 'q',
    });
    expect(code, err).toBe(0);
    expect(out).toMatch(/3 decided \(1 approved, 1 rejected, 0 won't fix, 1 duplicates\)/);
    expect(err).toMatch(/Saved but reverts/);
    const db2 = openDb(join(dir, 'basset.db'));
    expect(db2.repos.tickets.verdicts(a)[0]).toMatchObject({ verdict: 'rejected', reason: 'intended behavior', decided_by: 'human:tester', source: 'cli' });
    expect(db2.repos.tickets.get(b)).toMatchObject({ state: 'archived', duplicate_of: a });
    expect(db2.repos.tickets.verdicts(c)[0]).toMatchObject({ verdict: 'accepted', reason: 'looks real' });
    db2.close();
  });

  it('metrics prints the numbers and --json returns them', async () => {
    const r = await cli('metrics');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Precision by crawler role and mode/);
    expect(r.out).toMatch(/Duplicate rate: /);
    const j = await cli('--json', 'metrics', '--since', '30d');
    expect(JSON.parse(j.out)).toMatchObject({ window_days: 30, coverage: { routes: expect.any(Number) } });
    expect((await cli('metrics', '--since', 'soon')).code).toBe(1);
  });

  it('attach refuses jobs that are not running, and adapters that cannot attach', async () => {
    expect((await cli('attach', 'nope')).err).toMatch(/no job nope/);
    const db = openDb(join(dir, 'basset.db'));
    const now = new Date().toISOString();
    db.run(`INSERT INTO jobs (id, kind, dedupe_key, state, not_before, created_by, created_at) VALUES ('JA', 'crawl.ui', 'a:JA', 'running', :now, 't', :now)`, { now });
    db.run(`INSERT INTO runs (id, job_id, role, harness, started_at) VALUES ('RA', 'JA', 'crawl_ui', 'claude-code', :now)`, { now });
    db.close();
    expect((await cli('attach', 'JA')).err).toMatch(/cannot attach/);
  });

  it('notes show prints each prompt role\'s notes; notes import reads nothing new; init without target.auth needs the scout', async () => {
    const shown = await cli('notes', 'show');
    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toMatch(/## crawl_ui \(account role member\)\nnone/);
    expect((await cli('notes', 'import')).out).toMatch(/no prose changes/);
    const noAuth = join(dir, 'noauth.yaml');
    const raw = rawConfig() as Record<string, any>;
    writeFileSync(noAuth, stringify({ ...raw, db: join(dir, 'noauth.db'), target: { ...raw.target, auth: undefined } }));
    const r = await main(['--config', noAuth, 'init', '--no-scout', '--no-explore'], { io: { out: () => {}, err: () => {} } });
    expect(r).toBe(1);
    expect((await cli('scout', '--role', 'nobody')).err).toMatch(/no test account has role nobody/);
  });
});

describe('basset CLI: a failing capability probe', () => {
  let pdir: string;
  let pcfg: string;
  // An unhealthy harness and offline probe deps: no harness CLI, no browser, no network, no Docker.
  const unhealthy = () => {
    const h = new FakeHarness();
    (h as { health: FakeHarness['health'] }).health = async () => ({ ok: false, detail: 'not signed in' }) as never;
    return h;
  };
  const probe: ProbeOptions['deps'] = {
    launchBrowser: async () => ({ newPage: async () => ({ goto: async () => ({ status: () => 200 }) }), close: async () => {} }),
    lookup: async () => ({}),
    sandbox: () => ({ exec: async () => ({ output: 'blocked' }) }),
  };
  const run = async (...args: string[]) => {
    let out = ''; let err = '';
    Object.assign(process.env, ENV);
    const code = await main(['--config', pcfg, ...args], {
      io: { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } },
      context: (loaded) => ({ ...createContext(loaded.config, { secrets: loaded.secrets, baseDir: loaded.dir, runner: 'local',
        harnesses: new HarnessRegistry().register(unhealthy()) }), mcp: undefined }),
      probe,
    });
    return { code, out, err };
  };
  const rows = () => {
    const db = openDb(join(pdir, 'basset.db'));
    try {
      return {
        scoutRuns: db.all<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE role = 'scout'")[0]!.n,
        refresh: db.all<{ state: string; error: string | null }>("SELECT state, error FROM jobs WHERE kind = 'scout.refresh' ORDER BY created_at DESC, rowid DESC LIMIT 1")[0],
      };
    } finally { db.close(); }
  };

  beforeAll(() => {
    pdir = mkdtempSync(join(tmpdir(), 'basset-cli-probe-'));
    pcfg = join(pdir, 'basset.yaml');
    writeFileSync(pcfg, stringify(rawConfig({ harness: { default: 'fake' }, sandbox: { runner: 'docker' } })));   // the probe's sandbox checks (faked)
  });
  afterAll(() => rmSync(pdir, { recursive: true, force: true }));

  it('scout --probe-only exits 1 with the FAIL and fix lines, runs no scout, and fails the scout.refresh job', async () => {
    const r = await run('scout', '--probe-only');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/probe {4}FAIL harness fake: not signed in\n {9}fix: install the fake CLI/);
    expect(r.err).toMatch(/probe {4}ok {3}browser/);
    expect(rows()).toEqual({ scoutRuns: 0, refresh: { state: 'failed', error: 'capability probe failed' } });
  });

  it('init --no-explore --no-review exits 1 the same way and starts no scout run', async () => {
    const r = await run('init', '--no-explore', '--no-review');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/FAIL harness fake: not signed in\n {9}fix: install the fake CLI/);
    expect(r.out).not.toMatch(/scout {4}member/);
    expect(rows()).toEqual({ scoutRuns: 0, refresh: { state: 'failed', error: 'capability probe failed' } });
  });

  it('scout --probe-only --json prints { checks, failed } with name, ok, detail and fix', async () => {
    const r = await run('--json', 'scout', '--probe-only');
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out);
    expect(Object.keys(j)).toEqual(['checks', 'failed']);
    expect(j.failed).toEqual([{ name: 'harness fake', ok: false, detail: 'not signed in',
      fix: 'install the fake CLI and sign in with its own login (see docs/harness.md)' }]);
    expect(j.checks).toContainEqual({ name: 'browser', ok: true, detail: 'Chromium loads http://localhost:3100 (200)', fix: null });
  });
});

describe('basset accounts (target.account_creation)', () => {
  let adir: string;
  let acfg: string;
  const run = async (...args: string[]) => {
    let out = ''; let err = '';
    Object.assign(process.env, ENV);
    const code = await main(['--config', acfg, '--as', 'tester', ...args], { io: { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } } });
    return { code, out, err };
  };
  beforeAll(() => {
    adir = mkdtempSync(join(tmpdir(), 'basset-cli-accounts-'));
    acfg = join(adir, 'basset.yaml');
    writeFileSync(acfg, stringify({
      version: 1, name: 'cli-accounts', db: './basset.db',
      target: {
        base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'],
        auth: { plugin: 'auth-form-login', options: {} },
        accounts: [{ id: 'admin', role: 'admin', username: '${T_USER}', password: '${T_PASS}' }],
        account_creation: { enabled: true, creator_role: 'admin', roles: ['member'] },
      },
    }));
  });
  afterAll(() => rmSync(adir, { recursive: true, force: true }));

  it('warns at load when the creator would log in every time', async () => {
    const r = await run('accounts', 'list');
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/warning: target.account_creation is on but target.session.reuse is off/);
  });

  it('list shows orphans with label and username (never a password) and how to clean them up; retire --by-hand clears one', async () => {
    const db = openDb(join(adir, 'basset.db'));
    const now = new Date().toISOString();
    db.run(`INSERT INTO provisioned_accounts (id, role, label, username, notify, created_at, status)
      VALUES ('acct_orphan1', 'member', 'basset-0a1b2c', 'gen-1@generated.test', 0, :now, 'orphaned'),
             ('acct_live1', 'member', 'basset-3d4e5f', 'gen-2@generated.test', 0, :now, 'live')`, { now });
    db.close();
    const r = await run('accounts', 'list');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/acct_orphan1\s+member\s+orphaned/);
    expect(r.out).toContain('basset-0a1b2c');
    expect(r.out).toMatch(/1 account\(s\) need removing by hand/);
    expect(r.out).not.toMatch(/password/i);
    const j = JSON.parse((await run('--json', 'accounts', 'list')).out) as { accounts: { id: string; status: string }[] };
    expect(j.accounts.map((a) => [a.id, a.status]).sort()).toEqual([['acct_live1', 'live'], ['acct_orphan1', 'orphaned']]);
    expect((await run('accounts', 'retire', 'admin', '--by-hand')).code).toBe(1);        // never a configured account
    expect((await run('accounts', 'retire', 'acct_orphan1', '--by-hand')).code).toBe(0);
    expect((await run('accounts', 'list')).out).not.toContain('acct_orphan1');
  });

  it('resume clears a REAL_DATA pause; create without a verified recipe exits 1', async () => {
    const db = openDb(join(adir, 'basset.db'));
    db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('accounts.paused', :v, :now)`, { v: JSON.stringify({ reason: 'REAL_DATA', at: 'x' }), now: new Date().toISOString() });
    db.close();
    expect((await run('accounts', 'list')).out).toMatch(/account creation is paused: REAL_DATA/);
    expect((await run('accounts', 'resume')).out).toMatch(/account creation resumed/);
    const c = await run('accounts', 'create', '--role', 'member');
    expect(c.code).toBe(1);
    expect(c.err).toMatch(/no verified account creation recipe for role member/);
  });
});
