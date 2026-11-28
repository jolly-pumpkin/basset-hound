// Review UI: Gate 1 through server-rendered pages, evidence inline, decisions with reasons through
// core/board (source 'ui'), a per-process form token, and a 127.0.0.1-only listener.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContext, createLogger, parseConfig, type CoreContext } from '@basset/core';
import { createReviewApp, HOST, serveReviewUi } from '../src/index.ts';

let dir: string;
let ctx: CoreContext;

function seed(title: string): string {
  const now = new Date().toISOString();
  const job = `J${Math.random().toString(36).slice(2)}`;
  ctx.db.run(`INSERT INTO jobs (id, kind, dedupe_key, state, not_before, created_by, created_at) VALUES (:id, 'classify', :id, 'done', :now, 't', :now)`, { id: job, now });
  const run = ctx.db.repos.runs.start({ jobId: job, role: 'crawl.ui.browser' });
  const evDir = join(dir, 'evidence', run); mkdirSync(evDir, { recursive: true });
  writeFileSync(join(evDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(evDir, 'console.json'), '{"text":"TypeError: <script>x</script>"}');
  const shot = ctx.db.repos.evidence.insert({ runId: run, kind: 'screenshot', uri: pathToFileURL(join(evDir, 'shot.png')).href, mime: 'image/png', caption: 'page', sha256: 'x', bytes: 4 });
  const con = ctx.db.repos.evidence.insert({ runId: run, kind: 'console', uri: pathToFileURL(join(evDir, 'console.json')).href, mime: 'application/json', caption: 'console error', sha256: 'x', bytes: 10 });
  const f = ctx.db.repos.findings.insert({ runId: run, routeId: null, surface: 'ui', source: 'signal', kind: 'console_error', title, expected: null,
    observed: 'TypeError: x', reproSteps: [], severity: null, modelConfidence: null, fingerprint: null, evidenceIds: [shot, con] });
  const t = ctx.board.create({ title, surface: 'ui', primaryFindingId: f }, `job:${job}`);
  ctx.board.transition(t.id, 'triage', `job:${job}`);
  return t.id;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'basset-ui-'));
  const config = parseConfig({ version: 1, name: 'ui', db: join(dir, 'basset.db'),
    target: { base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'], auth: { plugin: 'auth-form-login', options: {} },
      accounts: [{ id: 'member', role: 'member', username: 'm', password: '${P}' }] },
    evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } } }, { P: 'x' }).config;
  ctx = createContext(config, { runner: 'local', baseDir: dir,
    log: createLogger({ level: 'silent', destination: new Writable({ write(_c, _e, cb) { cb(); } }) }) });
});
afterAll(() => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); });

describe('@basset/review-ui', () => {
  it('lists triage tickets and shows evidence inline, escaped', async () => {
    const id = seed('Console error on /dashboard');
    const app = createReviewApp(ctx, { actor: 'human:alice', token: 'T' });
    const list = await (await app.request('/')).text();
    expect(list).toContain(`/tickets/${id}`);
    const res = await app.request(`/tickets/${id}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toMatch(/<img src="\/evidence\/[^"]+"/);
    expect(body).toContain('TypeError: &lt;script&gt;x&lt;/script&gt;');
    expect(body).not.toContain('<script>x</script>');
    const ev = /\/evidence\/([^"]+)"/.exec(body)![1];
    const img = await app.request(`/evidence/${ev}`);
    expect(img.headers.get('content-type')).toBe('image/png');
  });

  it('records verdicts with reasons through the board, source ui', async () => {
    const app = createReviewApp(ctx, { actor: 'human:alice', token: 'T' });
    const a = seed('Saved but reverts'); const b = seed('Saved but reverts again'); const c = seed('Dead link');
    const post = (id: string, form: Record<string, string>) => app.request(`/tickets/${id}/decide`, { method: 'POST',
      body: new URLSearchParams({ token: 'T', ...form }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect((await post(a, { action: 'approve', reason: 'real bug' })).status).toBe(303);
    expect(ctx.db.repos.tickets.get(a)!.state).toBe('ready_to_fix');
    expect(ctx.db.repos.tickets.verdicts(a)[0]).toMatchObject({ verdict: 'accepted', reason: 'real bug', decided_by: 'human:alice', source: 'ui' });
    const noReason = await post(c, { action: 'reject', reason: '' });
    expect(noReason.headers.get('location')).toMatch(/error=/);
    expect(ctx.db.repos.tickets.get(c)!.state).toBe('triage');
    await post(c, { action: 'reject', reason: 'intended: known quirk' });
    expect(ctx.db.repos.tickets.verdicts(c)[0]).toMatchObject({ verdict: 'rejected', reason: 'intended: known quirk' });
    await post(b, { action: 'dup', duplicate_of: a, reason: '' });
    expect(ctx.db.repos.tickets.get(b)).toMatchObject({ state: 'archived', duplicate_of: a });
  });

  it('refuses a decision without the form token or from another origin', async () => {
    const app = createReviewApp(ctx, { actor: 'human:alice', token: 'T' });
    const id = seed('x');
    const bad = await app.request(`/tickets/${id}/decide`, { method: 'POST', body: new URLSearchParams({ token: 'nope', action: 'approve' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(bad.status).toBe(403);
    const cross = await app.request(`/tickets/${id}/decide`, { method: 'POST', body: new URLSearchParams({ token: 'T', action: 'approve' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' } });
    expect(cross.status).toBe(403);
    expect(ctx.db.repos.tickets.get(id)!.state).toBe('triage');
  });

  it('serves on 127.0.0.1 only', async () => {
    const s = await serveReviewUi(ctx, { actor: 'human:alice', port: 0 });
    try {
      expect(s.url.startsWith(`http://${HOST}:`)).toBe(true);
      const page = await fetch(s.url);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Triage');
    } finally { await s.close(); }
  });
});
