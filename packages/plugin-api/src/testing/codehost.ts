// CodeHost contract: a basset/* branch and a draft PR can be created, markReady clears draft,
// comments round-trip in order, getStatus reflects reviews, required checks and merges, and a branch
// outside basset/* is refused.
import { describe, expect, it } from 'vitest';
import type { CodeHost } from '../interfaces.ts';

export interface CodeHostHarness {
  host: CodeHost;
  /** owner/name (or whatever the host calls a repository). */
  repo: string;
  /** The default branch and its head commit. */
  base: string;
  baseSha: string;
  /** Pushes one new commit on top of base to an existing branch, as `git push` would; returns its sha. */
  pushCommit(branch: string): Promise<string>;
  /** Simulates a person reviewing the PR in the host's own UI. */
  humanReview(number: number, state: 'approved' | 'changes_requested' | 'commented', body: string, login: string): Promise<void>;
  /** Sets the result of the repository's required checks on the PR's head commit. */
  setChecks(number: number, state: 'pending' | 'passed' | 'failed'): Promise<void>;
  /** Simulates a person merging the PR. */
  merge(number: number): Promise<void>;
  /** Every comment body on the PR, oldest first. */
  comments(number: number): Promise<string[]>;
  cleanup?(): Promise<void>;
}

async function openPr(h: CodeHostHarness, branch: string) {
  await h.host.createBranch(h.repo, branch, h.baseSha);
  await h.pushCommit(branch);
  return h.host.openDraftPr({ repo: h.repo, branch, base: h.base, title: 'Fix: profile bio save fails', body: '## Bug\nSave returns 500.' });
}

export function describeCodeHostContract(name: string, factory: () => Promise<CodeHostHarness>): void {
  describe(`CodeHost contract: ${name}`, () => {
    it('opens a draft PR from a basset/* branch, and markReady clears draft', async () => {
      const h = await factory();
      try {
        const pr = await openPr(h, 'basset/T-contract-1-bio');
        expect(pr.number).toBeGreaterThan(0);
        expect(pr.url).toMatch(/^https?:\/\//);
        const s = await h.host.getStatus(h.repo, pr.number);
        expect(s).toMatchObject({ state: 'open', draft: true, mergedAt: null, reviews: [] });
        await h.host.markReady(h.repo, pr.number);
        expect((await h.host.getStatus(h.repo, pr.number)).draft).toBe(false);
      } finally { await h.cleanup?.(); }
    });

    it('refuses a branch outside basset/*', async () => {
      const h = await factory();
      try {
        await expect(h.host.createBranch(h.repo, 'main-hotfix', h.baseSha)).rejects.toThrow();
        await expect(h.host.openDraftPr({ repo: h.repo, branch: 'feature/x', base: h.base, title: 't', body: 'b' })).rejects.toThrow();
      } finally { await h.cleanup?.(); }
    });

    it('comments round-trip in order', async () => {
      const h = await factory();
      try {
        const pr = await openPr(h, 'basset/T-contract-2-bio');
        await h.host.comment(h.repo, pr.number, '| Check | Result |\n| --- | --- |\n| suite | pass |');
        await h.host.comment(h.repo, pr.number, 'second');
        expect(await h.comments(pr.number)).toEqual(['| Check | Result |\n| --- | --- |\n| suite | pass |', 'second']);
      } finally { await h.cleanup?.(); }
    });

    it('getStatus reflects reviews, required checks and merges', async () => {
      const h = await factory();
      try {
        const pr = await openPr(h, 'basset/T-contract-3-bio');
        await h.setChecks(pr.number, 'pending');
        expect((await h.host.getStatus(h.repo, pr.number)).checks).toBe('pending');
        await h.setChecks(pr.number, 'failed');
        expect((await h.host.getStatus(h.repo, pr.number)).checks).toBe('failed');
        await h.setChecks(pr.number, 'passed');
        expect((await h.host.getStatus(h.repo, pr.number)).checks).toBe('passed');
        await h.humanReview(pr.number, 'changes_requested', 'Please also cover the empty bio.', 'alice');
        await h.humanReview(pr.number, 'approved', 'Looks good.', 'bob');
        expect((await h.host.getStatus(h.repo, pr.number)).reviews).toEqual([
          { state: 'changes_requested', author: 'alice', body: 'Please also cover the empty bio.' },
          { state: 'approved', author: 'bob', body: 'Looks good.' },
        ]);
        await h.merge(pr.number);
        const s = await h.host.getStatus(h.repo, pr.number);
        expect(s.state).toBe('merged');
        expect(Number.isNaN(Date.parse(s.mergedAt ?? ''))).toBe(false);
      } finally { await h.cleanup?.(); }
    });
  });
}
