// M6 acceptance, fix: per_hour and max_open_prs gate the fixer, the 7 refusal codes hand the ticket
// back to a person, and the core never pushes work outside the limits (forbidden paths, too many
// lines, a new dependency, a non-basset branch, harness files).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { applyBioFix } from '@basset/conformance/fixer-repo';
import { enqueueQueueWork, FIX_REFUSAL_CODES, PENDING_TOOLS } from '../src/index.ts';
import { bench, branchFor, done, drain, fixResult, gitIn, goodFixer, prOf, readyTicket, refused, registry, ticketOf, type Bench } from './m6-helpers.ts';

const commitAll = (wd: string, msg = 'change') => { gitIn(wd, 'add', '-A'); gitIn(wd, 'commit', '--quiet', '-m', msg); };

const T = 60_000;

describe('M6 fix', () => {
  const benches: Bench[] = [];
  afterEach(async () => { while (benches.length) await benches.pop()!.cleanup(); });
  const make = async (...a: Parameters<typeof bench>) => { const b = await bench(...a); benches.push(b); return b; };

  it('opens a draft PR from a basset/* branch, moves the ticket to verifying and enqueues verify', async () => {
    const b = await make(goodFixer);
    const id = readyTicket(b.ctx);
    await drain(b, 'fix');
    const t = b.ctx.db.repos.tickets.get(id)!;
    expect(t.state).toBe('verifying');
    const pr = prOf(b.ctx, id)!;
    expect(pr).toMatchObject({ state: 'verifying', branch: branchFor(id), repo: 'example-org/demo', number: 1 });
    expect(pr.changed_lines).toBeGreaterThan(0);
    expect(b.gh.pulls.get(1)).toMatchObject({ draft: true, head: branchFor(id), base: 'main' });
    expect(b.gh.ref(branchFor(id))).toBe(pr.head_sha);                       // the core pushed the agent's commit
    expect(b.gh.pulls.get(1)!.body).toContain('## Root cause');
    expect(b.ctx.db.repos.jobs.list({ kind: 'verify' })).toHaveLength(1);
    // The fixer ran in the repo checkout with the ticket in its prompt; no token reached it.
    const spec = b.fake.calls[0]!;
    expect(spec.role).toBe('fix');
    expect(spec.input).toContain(id);
    expect(JSON.stringify(spec.env)).not.toContain('test-token');
    expect(PENDING_TOOLS['repo.repro']).toBeUndefined();
    expect(spec.allowedTools).toContain('repo.repro');
  }, T);

  it.each(FIX_REFUSAL_CODES.map((c) => [c]))('refusal %s moves the ticket to needs_human with the code, and nothing is pushed', async (code) => {
    const b = await make((spec: JobSpec) => ({
      // A refusing fixer that left an edit behind: it is recorded and discarded.
      edits: (wd: string) => writeFileSync(join(wd, 'scratch.txt'), 'left over'),
      envelope: refused(spec, code, 'This needs a decision first.'),
    }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
    const ev = b.ctx.db.repos.tickets.events(id).at(-1)!;
    expect(ev.reason).toContain(code);
    expect(b.ctx.db.get<{ refusal_code: string }>(`SELECT refusal_code FROM runs WHERE role = 'fix'`)!.refusal_code).toBe(code);
    expect(prOf(b.ctx, id)).toBeUndefined();
    expect(b.gh.pulls.size).toBe(0);
    expect(b.ctx.db.repos.audit.list({ subject: id }).find((a) => a.action === 'fix.needs_human')!.detail).toContain('scratch.txt');
  }, T);

  it('there are exactly the 7 refusal codes', () => {
    expect([...FIX_REFUSAL_CODES].sort()).toEqual(['AMBIGUOUS', 'CANNOT_REPRODUCE', 'FORBIDDEN_AREA', 'NO_FAILING_TEST', 'PRODUCT_CALL',
      'TEST_LOOKS_WRONG', 'TOO_LARGE']);
  }, T);

  it('per_hour: the scan starts at most per_hour fixes an hour, one at a time', async () => {
    const b = await make(goodFixer, { fix: { per_hour: 1, max_open_prs: 5 } });
    const a = readyTicket(b.ctx, 'first'); readyTicket(b.ctx, 'second');
    const reg = registry('fix');
    expect(enqueueQueueWork(b.ctx, reg)).toBe(1);
    expect(enqueueQueueWork(b.ctx, reg)).toBe(0);                            // one at a time
    await drain(b, 'fix');
    expect(b.ctx.db.repos.tickets.get(a)!.state).toBe('verifying');
    expect(enqueueQueueWork(b.ctx, reg)).toBe(0);                            // the hour's budget is used
    expect(b.ctx.db.repos.jobs.list({ kind: 'fix' })).toHaveLength(1);
  }, T);

  it('max_open_prs: no new fix while that many PRs are open; a hand-enqueued fix does not start either', async () => {
    const b = await make(goodFixer, { fix: { per_hour: 10, max_open_prs: 1 } });
    readyTicket(b.ctx, 'first'); const second = readyTicket(b.ctx, 'second');
    await drain(b, 'fix');
    expect(b.ctx.db.repos.prs.openCount()).toBe(1);
    expect(enqueueQueueWork(b.ctx, registry('fix'))).toBe(0);
    const { job } = b.ctx.queue.enqueue({ kind: 'fix', subject: second, createdBy: 'test' });
    await drain(b, 'fix');
    expect(b.ctx.db.repos.jobs.get(job.id)).toMatchObject({ state: 'done' });
    expect(b.ctx.db.repos.tickets.get(second)!.state).toBe('ready_to_fix');
  }, T);

  const violations: [string, (wd: string, spec: JobSpec) => void, string, Record<string, unknown>][] = [
    ['a forbidden path', (wd, spec) => {
      applyBioFix(wd, branchFor(ticketOf(spec)));
      mkdirSync(join(wd, '.github', 'workflows'), { recursive: true });
      writeFileSync(join(wd, '.github', 'workflows', 'ci.yml'), 'on: push\n');
      commitAll(wd);
    }, 'FORBIDDEN_AREA', {}],
    ['too many changed lines', (wd, spec) => applyBioFix(wd, branchFor(ticketOf(spec))), 'TOO_LARGE', { max_changed_lines: 5 }],
    ['a new dependency', (wd, spec) => {
      applyBioFix(wd, branchFor(ticketOf(spec)));
      writeFileSync(join(wd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/left-pad': { version: '1.3.0' } } }));
      commitAll(wd);
    }, 'FORBIDDEN_AREA', {}],
    ['harness files', (wd, spec) => {
      applyBioFix(wd, branchFor(ticketOf(spec)));
      mkdirSync(join(wd, '.basset', 'claude-home'), { recursive: true });
      writeFileSync(join(wd, '.basset', 'claude-home', 'credentials.json'), '{"token":"x"}');
      gitIn(wd, 'add', '-f', '.basset');
      gitIn(wd, 'commit', '--quiet', '-m', 'oops');
    }, 'HARNESS_FILES', {}],
  ];

  it.each(violations)('%s: the core refuses to push (needs_human, no PR, no remote branch)', async (_name, edit, code, fix) => {
    const b = await make((spec: JobSpec) => ({ edits: (wd: string) => edit(wd, spec), envelope: done(spec, fixResult(branchFor(ticketOf(spec)))) }),
      { fix });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
    expect(b.ctx.db.repos.tickets.events(id).at(-1)!.reason).toContain(code);
    expect(b.gh.pulls.size).toBe(0);
    expect(b.gh.ref(branchFor(id))).toBeNull();
  }, T);

  it('a branch outside basset/* is never pushed', async () => {
    const b = await make((spec: JobSpec) => ({ edits: (wd: string) => applyBioFix(wd, 'fix-bio'), envelope: done(spec, fixResult('fix-bio')) }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
    expect(b.ctx.db.repos.tickets.events(id).at(-1)!.reason).toContain('BRANCH');
    expect(b.gh.ref('fix-bio')).toBeNull();
    expect(b.gh.pulls.size).toBe(0);
  }, T);
});
