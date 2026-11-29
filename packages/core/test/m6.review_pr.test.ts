// M6 acceptance, review_pr (OPEN): off by default; when enabled it runs after every code check
// passed, a high-confidence issue keeps the PR from ready, medium and low issues are only shown.
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { applyBioFix } from '@basset/conformance/fixer-repo';
import { reviewHarness } from '../src/index.ts';
import { testConfig as testConfigDefaults } from './helpers.ts';
import { bench, branchFor, done, drain, fixResult, prOf, readyTicket, ticketOf, type Bench } from './m6-helpers.ts';

const T = 120_000;

function script(issues: { confidence: 'high' | 'medium' | 'low' }[]) {
  return (spec: JobSpec) => {
    if (spec.role === 'review_pr') {
      return { envelope: done(spec, { recommendation: issues.some((i) => i.confidence === 'high') ? 'send_back_once' : 'ready_for_review',
        issues: issues.map((i) => ({ kind: 'test_not_exercising', file: 'test/profile-bio-save.test.ts', line: 7, confidence: i.confidence,
          explanation: `a ${i.confidence} concern` })) }) };
    }
    const branch = branchFor(ticketOf(spec));
    return { edits: (wd: string) => applyBioFix(wd, branch), envelope: done(spec, fixResult(branch)) };
  };
}

describe('M6 review_pr', () => {
  const benches: Bench[] = [];
  afterEach(async () => { while (benches.length) await benches.pop()!.cleanup(); });
  const make = async (...a: Parameters<typeof bench>) => { const b = await bench(...a); benches.push(b); return b; };

  it('is off by default: no reviewer run, no review_pr row', async () => {
    expect(testConfigDefaults().review_pr).toEqual({ enabled: false, harness: null, model: null });
    const b = await make(script([{ confidence: 'high' }]));
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    expect(b.fake.calls.map((c) => c.role)).toEqual(['fix']);
    expect(b.ctx.db.repos.verifications.forPr(prOf(b.ctx, id)!.id).map((v) => v.check_name)).not.toContain('review_pr');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');
  }, T);

  it('enabled: a high issue keeps the PR from ready and sends it back', async () => {
    const b = await make(script([{ confidence: 'high' }, { confidence: 'low' }]), { config: { review_pr: { enabled: true, harness: 'fake' } } });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    const review = b.fake.calls.find((c) => c.role === 'review_pr')!;
    expect(review.input).toContain('fail_first: pass');                       // it sees the check results and the diff
    expect(review.input).toContain('app/api/profile/bio/route.ts');
    const row = b.ctx.db.repos.verifications.forPr(prOf(b.ctx, id)!.id).find((v) => v.check_name === 'review_pr')!;
    expect(row).toMatchObject({ passed: 0 });
    expect(row.detail).toContain('[high] test_not_exercising');
    expect(prOf(b.ctx, id)!.state).not.toBe('ready');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('fixing');            // the one revise round
  }, T);

  it('enabled: medium and low issues are shown in the table but do not block', async () => {
    const b = await make(script([{ confidence: 'medium' }, { confidence: 'low' }]), { config: { review_pr: { enabled: true, harness: 'fake' } } });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('in_review');
    const table = b.gh.comments.find((c) => c.issue === prOf(b.ctx, id)!.number)!.body;
    expect(table).toContain('| review_pr | pass |');
    expect(table).toContain('[medium] test_not_exercising');
  }, T);

  it('prefers a different model family from the fixer', () => {
    const c = testConfigDefaults({ harness: { roles: { fix: { harness: 'claude-code' } } } });
    expect(reviewHarness(c, ['claude-code', 'codex']).harness).toBe('codex');
    expect(reviewHarness(testConfigDefaults({ harness: { roles: { fix: { harness: 'codex' } } } }), ['claude-code', 'codex']).harness).toBe('claude-code');
    expect(reviewHarness(testConfigDefaults({ review_pr: { enabled: true, harness: 'claude-code' } }), ['claude-code', 'codex']).harness).toBe('claude-code');
  });
});
