import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { createContext, createLogger, parseConfig, type BassetConfig, type CoreContext } from '../src/index.ts';

export const minimalRaw = () => ({
  version: 1,
  name: 'test',
  target: {
    base_url: 'http://localhost:3100',
    allowed_hosts: ['localhost:3100'],
    auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
    accounts: [{ id: 'member', role: 'member', username: '${T_USER}', password: '${T_PASS}' }],
  },
});

export const testEnv = { T_USER: 'member', T_PASS: 'not-a-real-password' };

export function tmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'basset-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function testConfig(overrides: Record<string, unknown> = {}): BassetConfig {
  return parseConfig({ ...minimalRaw(), ...overrides }, testEnv).config;
}

export const silentLog = () => createLogger({ level: 'silent', destination: new Writable({ write(_c, _e, cb) { cb(); } }) });

export function testContext(overrides: Record<string, unknown> = {}): CoreContext & { cleanup: () => void } {
  const { dir, cleanup } = tmpDir();
  const config = testConfig({ db: join(dir, 'basset.db'), ...overrides });
  const ctx = createContext(config, { log: silentLog() });
  return { ...ctx, cleanup: () => { ctx.db.close(); cleanup(); } };
}

/** Inserts the minimum rows a ticket needs (job -> run -> finding) and returns the finding id. */
export function seedFinding(ctx: CoreContext, opts: { role?: string; mode?: string; harness?: string } = {}): string {
  const { job } = ctx.queue.enqueue({ kind: 'crawl.ui', dedupeKey: `seed:${Math.random()}`, createdBy: 'test' });
  const runId = ctx.db.repos.runs.start({ jobId: job.id, role: opts.role ?? 'crawl_ui', mode: opts.mode ?? 'functional',
    harness: opts.harness ?? 'fake' });
  const id = `f_${Math.random().toString(36).slice(2)}`;
  // Labelled, as classify leaves it, so queue scans do not pick seeded findings up.
  ctx.db.run(`INSERT INTO findings (id, run_id, surface, source, kind, title, observed, repro_steps, evidence_ids, confidence_label, created_at)
    VALUES (:id, :run, 'ui', 'ai', 'contradiction', 'Saved but reverts', 'value reverted', '[]', '["e1"]', 'confirmed', :at)`,
  { id, run: runId, at: new Date().toISOString() });
  return id;
}

/** job:<id> of a (finished) classify job: the only actor allowed to create tickets. */
export function classifyActor(ctx: CoreContext): string {
  const id = `JC${Math.random().toString(36).slice(2)}`;
  const at = new Date().toISOString();
  ctx.db.run(`INSERT INTO jobs (id, kind, dedupe_key, state, not_before, created_by, created_at)
    VALUES (:id, 'classify', :key, 'done', :at, 'test', :at)`, { id, key: `seed:${id}`, at });
  return `job:${id}`;
}
