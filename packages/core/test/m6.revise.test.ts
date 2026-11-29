// M6 acceptance, revise: one round, then needs_human. Verify's first failure and a reviewer's change
// request share the one budget (design addendum 26); a merge moves the ticket to merged.
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { applyBioFix } from '@basset/conformance/fixer-repo';
import { runCodeHostSync } from '../src/index.ts';
import { bench, branchFor, done, drain, fixResult, gitIn, prOf, readyTicket, refused, ticketOf, type Bench } from './m6-helpers.ts';

const T = 120_000;

/** First the fix deletes a test (verification fails); the revise round restores it. */
function fixerThatLearns(o: { reviseFixes: boolean; reviseRefuses?: string }) {
  return (spec: JobSpec) => {
    const branch = branchFor(ticketOf(spec));
    if (spec.role === 'fix') {
      return { edits: (wd: string) => { applyBioFix(wd, branch); rmSync(join(wd, 'test', 'users.test.ts')); gitIn(wd, 'add', '-A'); gitIn(wd, 'commit', '--quiet', '-m', 'x'); },
        envelope: done(spec, fixResult(branch)) };
    }
    if (o.reviseRefuses) return { envelope: refused(spec, o.reviseRefuses, 'Alice and Bob ask for opposite things.') };
    return {
      edits: (wd: string) => {
        if (o.reviseFixes) gitIn(wd, 'checkout', 'HEAD~1', '--', 'test/users.test.ts');
        else rmSync(join(wd, 'test', 'store.test.ts'));
        gitIn(wd, 'add', '-A'); gitIn(wd, 'commit', '--quiet', '-m', 'address review');
      },
      envelope: done(spec, fixResult(branch), 'Restored the test I removed.'),
    };
  };
}

describe('M6 revise', () => {
  const benches: Bench[] = [];
  afterEach(async () => { while (benches.length) await benches.pop()!.cleanup(); });
  const make = async (...a: Parameters<typeof bench>) => { const b = await bench(...a); benches.push(b); return b; };

  it('first failure -> one revise round with the failure output -> verify passes -> in_review', async () => {
    const b = await make(fixerThatLearns({ reviseFixes: true }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify', 'revise');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');
    const pr = prOf(b.ctx, id)!;
    expect(pr).toMatchObject({ state: 'ready', revision_rounds: 1 });
    const revise = b.fake.calls.find((c) => c.role === 'revise')!;
    expect(revise.input).toContain('deleted test file test/users.test.ts');    // the failure output, not the checklist
    expect(revise.input).not.toContain('no_weakened_tests, scope, fail_first');
    const states = b.ctx.db.repos.tickets.events(id).map((e) => e.to_state);
    expect(states).toEqual(['new', 'triage', 'ready_to_fix', 'fixing', 'verifying', 'fixing', 'verifying', 'in_review']);
    const tables = b.gh.comments.filter((c) => c.issue === pr.number && c.body.startsWith('**Basset verification**'));
    expect(tables).toHaveLength(2);
    expect(b.gh.comments.filter((c) => c.issue === pr.number)[0]!.body).toContain('Not ready');   // the first comment is the first table
  }, T);

  it('second failure after the one round -> needs_human', async () => {
    const b = await make(fixerThatLearns({ reviseFixes: false }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify', 'revise');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
    expect(b.ctx.db.repos.jobs.list({ kind: 'revise' })).toHaveLength(1);
    expect(prOf(b.ctx, id)).toMatchObject({ state: 'changes_requested', revision_rounds: 1 });
  }, T);

  it('REVIEWER_DISAGREEMENT in revise -> needs_human', async () => {
    const b = await make(fixerThatLearns({ reviseFixes: true, reviseRefuses: 'REVIEWER_DISAGREEMENT' }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify', 'revise');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
    expect(b.ctx.db.repos.tickets.events(id).at(-1)!.reason).toContain('REVIEWER_DISAGREEMENT');
  }, T);

  it('sync: a change request starts the round; a second one goes to needs_human; reviews by nobody new change nothing', async () => {
    const b = await make((spec: JobSpec) => {
      const branch = branchFor(ticketOf(spec));
      if (spec.role === 'fix') return { edits: (wd: string) => applyBioFix(wd, branch), envelope: done(spec, fixResult(branch)) };
      return {
        edits: (wd: string) => {
          appendFileSync(join(wd, 'test', 'profile-bio-save.test.ts'), '\n// covers an empty bio too\n');
          gitIn(wd, 'add', '-A'); gitIn(wd, 'commit', '--quiet', '-m', 'cover empty bio');
        },
        envelope: done(spec, fixResult(branch)),
      };
    });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');
    const pr = prOf(b.ctx, id)!;
    expect((await runCodeHostSync(b.ctx, 'job:sync-test'))).toMatchObject({ checked: 1, revisions: 0 });
    b.gh.human('alice').review(pr.number!, 'changes_requested', 'Please also cover an empty bio.');
    expect(await runCodeHostSync(b.ctx, 'job:sync-test')).toMatchObject({ revisions: 1 });
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('fixing');
    await drain(b, 'revise', 'verify');
    expect(b.fake.calls.find((c) => c.role === 'revise')!.input).toContain('Please also cover an empty bio.');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');
    expect(await runCodeHostSync(b.ctx, 'job:sync-test')).toMatchObject({ revisions: 0, needsHuman: 0 });   // the same review again: nothing
    b.gh.human('bob').review(pr.number!, 'changes_requested', 'Still not right.');
    expect(await runCodeHostSync(b.ctx, 'job:sync-test')).toMatchObject({ needsHuman: 1 });
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
  }, T);

  it('sync: a merge moves the ticket from in_review to merged', async () => {
    const b = await make((spec: JobSpec) => ({ edits: (wd: string) => applyBioFix(wd, branchFor(ticketOf(spec))), envelope: done(spec, fixResult(branchFor(ticketOf(spec)))) }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const pr = prOf(b.ctx, id)!;
    b.gh.human('maintainer').merge(pr.number!);
    expect(await runCodeHostSync(b.ctx, 'job:sync-test')).toMatchObject({ merged: 1 });
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('merged');
    expect(prOf(b.ctx, id)!.state).toBe('merged');
    expect(prOf(b.ctx, id)!.merged_at).toBeTruthy();
    expect(b.ctx.db.repos.prs.openCount()).toBe(0);
  }, T);
});
