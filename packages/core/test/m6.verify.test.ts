// M6 acceptance, verify: every code check runs from fresh clones; a PR that deletes a test, adds a
// skip, or whose test passes on base is never marked ready; ci and repro_gone behave as designed;
// the verification table is the PR's first comment and every result is a verifications row.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { applyBioFix } from '@basset/conformance/fixer-repo';
import { CODE_CHECKS, LocalCommandRunner, runChecks, codeHostFor, fixConfig, type CheckResult } from '../src/index.ts';
import { bench, branchFor, done, drain, fixResult, gitIn, goodFixer, prOf, readyTicket, ticketOf, type Bench } from './m6-helpers.ts';

const T = 120_000;

/** A fixer whose PR passes the core's push checks but must not pass verification. */
const badFixer = (edit: (wd: string, branch: string) => void) => (spec: JobSpec) => ({
  edits: (wd: string) => edit(wd, branchFor(ticketOf(spec))),
  envelope: done(spec, fixResult(branchFor(ticketOf(spec)))),
});

const commitAll = (wd: string) => { gitIn(wd, 'add', '-A'); gitIn(wd, 'commit', '--quiet', '-m', 'more'); };

function results(b: Bench, ticket: string): Record<string, { passed: number; detail: string | null }> {
  const pr = prOf(b.ctx, ticket)!;
  return Object.fromEntries(b.ctx.db.repos.verifications.forPr(pr.id).map((v) => [v.check_name, { passed: v.passed, detail: v.detail }]));
}

function expectNotReady(b: Bench, ticket: string) {
  const pr = prOf(b.ctx, ticket)!;
  expect(pr.state).not.toBe('ready');
  expect(b.gh.pulls.get(pr.number!)!.draft).toBe(true);
  expect(b.ctx.db.repos.tickets.get(ticket)!.state).not.toBe('in_review');
}

describe('M6 verify', () => {
  const benches: Bench[] = [];
  afterEach(async () => { while (benches.length) await benches.pop()!.cleanup(); });
  const make = async (...a: Parameters<typeof bench>) => { const b = await bench(...a); benches.push(b); return b; };

  it('a good PR passes every code check, is marked ready, and the ticket goes to in_review', async () => {
    const b = await make(goodFixer);
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const r = results(b, id);
    expect(Object.keys(r).sort()).toEqual([...CODE_CHECKS].sort());
    for (const c of CODE_CHECKS) expect(r[c]!.passed, `${c}: ${r[c]!.detail}`).toBe(1);
    expect(r.repro_gone!.detail).toMatch(/^skipped: no preview/);
    expect(r.ci!.detail).toContain('none required counts as passed');
    expect(r.fail_first!.detail).toContain('test/profile-bio-save.test.ts: base fails, head passes');
    const pr = prOf(b.ctx, id)!;
    expect(pr.state).toBe('ready');
    expect(b.gh.pulls.get(pr.number!)!.draft).toBe(false);
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');
    // The verification table is the PR's first comment.
    const comments = b.gh.comments.filter((c) => c.issue === pr.number);
    expect(comments[0]!.body).toMatch(/^\*\*Basset verification\*\*/);
    expect(comments[0]!.body).toContain('| repro_gone | skipped |');
    expect(comments[0]!.body).toContain('| fail_first | pass |');
    // The verifier ran no agent.
    expect(b.fake.calls.map((c) => c.role)).toEqual(['fix']);
  }, T);

  it('a PR that deletes a test is never marked ready', async () => {
    const b = await make(badFixer((wd, branch) => { applyBioFix(wd, branch); rmSync(join(wd, 'test', 'users.test.ts')); commitAll(wd); }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const r = results(b, id);
    expect(r.no_weakened_tests).toMatchObject({ passed: 0 });
    expect(r.no_weakened_tests!.detail).toContain('deleted test file test/users.test.ts');
    expectNotReady(b, id);
  }, T);

  it('a PR that adds a skip is never marked ready', async () => {
    const b = await make(badFixer((wd, branch) => {
      applyBioFix(wd, branch);
      const p = join(wd, 'test', 'store.test.ts');
      writeFileSync(p, readFileSync(p, 'utf8').replace("test('the store starts empty'", "test.skip('the store starts empty'"));
      commitAll(wd);
    }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const r = results(b, id);
    expect(r.no_weakened_tests).toMatchObject({ passed: 0 });
    expect(r.no_weakened_tests!.detail).toContain('added skip marker .skip(');
    expectNotReady(b, id);
  }, T);

  it('a PR whose new test passes on base is never marked ready', async () => {
    const b = await make(badFixer((wd, branch) => {
      gitIn(wd, 'checkout', '--quiet', '-B', branch);
      writeFileSync(join(wd, 'test', 'bio-signed-out.test.ts'), `import { expect, test } from 'bun:test';
import { signInAs } from './helpers.ts';
const route = await import('@/app/api/profile/bio/route');
test('signed out cannot read', async () => { signInAs(undefined); expect((await route.GET()).status).toBe(401); });
`);
      commitAll(wd);
    }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const r = results(b, id);
    expect(r.fail_first).toMatchObject({ passed: 0 });
    expect(r.fail_first!.detail).toContain('test/bio-signed-out.test.ts: base passes');
    expectNotReady(b, id);
  }, T);

  it('a PR with no new or changed test fails fail_first; one that breaks the suite fails suite', async () => {
    const b = await make(badFixer((wd, branch) => {
      applyBioFix(wd, branch, { withTest: false });
      writeFileSync(join(wd, 'lib', 'users.ts'), readFileSync(join(wd, 'lib', 'users.ts'), 'utf8').replace("password: 'demo-member'", "password: 'changed'"));
      commitAll(wd);
    }));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const r = results(b, id);
    expect(r.fail_first).toMatchObject({ passed: 0, detail: 'the PR adds or changes no test file (by fix.test_globs)' });
    expect(r.suite).toMatchObject({ passed: 0 });
    expectNotReady(b, id);
  }, T);

  it('ci: waits for pending required checks, passes when they pass, fails when one fails', async () => {
    const b = await make(goodFixer);
    const id = readyTicket(b.ctx);
    await drain(b, 'fix');
    const pr = prOf(b.ctx, id)!;
    b.gh.setChecks(pr.number!, 'pending');
    setTimeout(() => b.gh.setChecks(pr.number!, 'passed'), 300);
    await drain(b, 'verify');
    expect(results(b, id).ci).toMatchObject({ passed: 1 });
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');

    const id2 = readyTicket(b.ctx, 'second');
    b.ctx.config.fix!.per_hour = 10;
    await drain(b, 'fix');
    const pr2 = prOf(b.ctx, id2)!;
    b.gh.setChecks(pr2.number!, 'failed');
    await drain(b, 'verify');
    expect(results(b, id2).ci).toMatchObject({ passed: 0, detail: 'a required check failed' });
    expectNotReady(b, id2);
  }, T);

  it('repro_gone runs the repro against the PR preview when preview_url_template is set', async () => {
    const b = await make(goodFixer, { fix: { preview_url_template: 'https://pr-{number}.preview.example.test' } });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix');
    const pr = prOf(b.ctx, id)!;
    const host = await codeHostFor(b.ctx);
    const env = (status: 'present' | 'gone', root: string) => ({
      config: b.ctx.config, fix: fixConfig(b.ctx.config, b.ctx.db), commands: new LocalCommandRunner(), remote: { url: b.repo.origin, username: null, password: null },
      host, repo: pr.repo, prNumber: pr.number!, baseSha: pr.base_sha!, headSha: pr.head_sha!, workRoot: join(b.repo.root, root),
      signal: new AbortController().signal, ciPollMs: 10,
      repro: async (url: string) => { expect(url).toBe(`https://pr-${pr.number}.preview.example.test`); return { status, output: '' }; },
    });
    const by = (rs: CheckResult[]) => rs.find((r) => r.name === 'repro_gone')!;
    expect(by(await runChecks(env('gone', 'v1')))).toMatchObject({ passed: true, skipped: false });
    expect(by(await runChecks(env('present', 'v2')))).toMatchObject({ passed: false, skipped: false });
  }, T);

  it('revision_rounds 0: a failed verification goes straight to needs_human', async () => {
    const b = await make(badFixer((wd, branch) => { applyBioFix(wd, branch); rmSync(join(wd, 'test', 'users.test.ts')); commitAll(wd); }),
      { fix: { revision_rounds: 0 } });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('needs_human');
    expect(b.ctx.db.repos.jobs.list({ kind: 'revise' })).toHaveLength(0);
  }, T);
});
