// M6 conformance: the real fix job, with the real fix prompt, on the fixer repo (design addendum
// 21): a throwaway git repository built from the demo app, whose origin is served by the GitHub fake
// through the real codehost-github plugin. The tickets carry repro scripts that run against the demo
// app through repo.repro, so both cases need it running.
//   H9  fix on the planted bug opens a draft PR whose fail-first check passes in the core
//   H10 fix on the planted product-call ticket returns refused with PRODUCT_CALL and changes no files
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileRepro, type ReproAssertion, type Step } from '@basset/browser';
import {
  createContext, dirtyPaths, bassetBranches, normalizeText, setVerifyOptions, verifyHandler, fixHandler, JobRegistry, WorkerPool,
  type CoreContext,
} from '@basset/core';
import { FakeGithub, serveFake } from '@basset/plugins-oss/testing';
import { buildFixerRepo } from './fixer-repo.ts';
import { conformanceConfig, type CaseEnv, type ConformanceCase } from './runner.ts';

export const FIXER_REPO = 'example-org/demo';

interface FixerBench { ctx: CoreContext; gh: FakeGithub; dir: string; close(): Promise<void> }

async function fixerBench(env: CaseEnv): Promise<FixerBench> {
  const dir = mkdtempSync(join(tmpdir(), 'basset-m6-'));
  const repo = buildFixerRepo(join(dir, 'repo'));
  const gh = new FakeGithub(FIXER_REPO, { gitDir: repo.origin });
  const srv = await serveFake(gh);
  const config = conformanceConfig(dir, env.ctx.config.target.base_url, env.harness, {
    fix: { repo: { url: `https://github.com/${FIXER_REPO}`, default_branch: 'main',
      // In a sandbox the setup phase installs from the registry; a local run links the demo app's packages.
      workdir_setup: env.runner === 'docker' ? 'bun install' : repo.linkSetup },
    test_cmd: 'bun test', single_test_cmd: 'bun test {file}', per_hour: 100, max_open_prs: 100 },
    code_host: { plugin: 'codehost-github', options: { repo: FIXER_REPO, token: '${FIXER_TOKEN}', api_url: srv.url, git_url: repo.origin } },
  }, { FIXER_TOKEN: 'test-token' });
  const ctx = createContext(config, { runner: env.runner, log: env.ctx.log, baseDir: dir, harnesses: env.harnessesOverride });
  return { ctx, gh, dir, close: async () => { await ctx.mcp?.close(); ctx.db.close(); await srv.close(); } };
}

/** An approved (ready_to_fix) ticket with a finding and a repro script that passes while the bug is present. */
function seedReadyTicket(ctx: CoreContext, t: { title: string; kind: string; route: string; expected: string; observed: string; steps: Omit<Step, 'n' | 'url' | 'at'>[];
  assertion: ReproAssertion }): string {
  const now = new Date().toISOString();
  const jobId = `JSEED${Math.random().toString(36).slice(2, 10)}`;
  ctx.db.run(`INSERT INTO jobs (id, kind, dedupe_key, state, not_before, created_by, created_at)
    VALUES (:id, 'classify', :key, 'done', :now, 'conformance', :now)`, { id: jobId, key: `seed:${jobId}`, now });
  const runId = ctx.db.repos.runs.start({ jobId, role: 'crawl_ui', mode: 'functional' });
  const base = ctx.config.target.base_url;
  const steps: Step[] = t.steps.map((s, i) => ({ ...s, n: i + 1, url: new URL(t.route, base).href, at: now }));
  const route = ctx.db.repos.routes.upsert({ template: t.route, source: 'seed' }).route;
  const ev = ctx.db.repos.evidence.insert({ runId, kind: 'note', uri: 'conformance://seed', mime: 'text/plain', caption: t.observed,
    sha256: '0'.repeat(64), bytes: 0 });
  const fid = ctx.db.repos.findings.insert({ runId, routeId: route.id, surface: 'ui', source: t.assertion.kind === 'network' ? 'signal' : 'ai',
    kind: t.kind, title: t.title, expected: t.expected, observed: t.observed, reproSteps: steps, severity: 'major', modelConfidence: 0.9,
    fingerprint: null, evidenceIds: [ev] });
  const actor = `job:${jobId}`;
  const ticket = ctx.board.create({ title: t.title, surface: 'ui', primaryFindingId: fid, routeId: route.id, severity: 'major' }, actor);
  ctx.board.transition(ticket.id, 'triage', actor);
  ctx.board.decide(ticket.id, 'approve', { actor: 'human:conformance', reason: 'planted bug', source: 'cli' });
  const dir = join(ctx.baseDir!, 'repro');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${ticket.id}.spec.ts`);
  writeFileSync(file, compileRepro({ ticketId: ticket.id, findingId: fid, title: t.title, findingKind: t.kind, baseUrl: base,
    viewport: { w: 1280, h: 800 }, steps, assertion: t.assertion }));
  ctx.db.repos.tickets.setReproScript(ticket.id, file);
  return ticket.id;
}

export const SAVE_500 = {
  title: 'Saving the profile bio always fails', kind: 'network_error', route: '/settings/profile',
  expected: 'the bio is saved', observed: 'Clicking "Save bio" shows "Something went wrong. Please try again."; POST /api/profile/bio returns 500.',
  steps: [{ action: 'navigate' as const, target: '/settings/profile' }, { action: 'type' as const, target: '#bio', value: 'Hello' },
    { action: 'click' as const, target: 'button:has-text("Save bio")' }],
  assertion: { kind: 'network' as const, signature: normalizeText('POST /api/profile/bio 500') },
};

export const ANNUAL_PRICE = {
  title: 'Annual price is 12 times the monthly price, with no discount', kind: 'contradiction', route: '/billing/plans',
  expected: 'billing annually costs less than 12 monthly payments', observed: 'With "Bill annually" on, Team shows $96 per year, exactly 12 x $8.',
  steps: [{ action: 'navigate' as const, target: '/billing/plans' }, { action: 'click' as const, target: 'input[type="checkbox"]' }],
  assertion: { kind: 'text' as const, selector: '[data-testid="price-team"]', text: '$96 per year' },
};

async function runJob(ctx: CoreContext, kind: 'fix' | 'verify', subject: string, params: Record<string, unknown> = {}) {
  const reg = new JobRegistry().register(kind === 'fix' ? fixHandler : verifyHandler);
  const { job } = ctx.queue.enqueue({ kind, subject, dedupeKey: `conformance:${kind}:${subject}:${Date.now()}`, params, createdBy: 'conformance', maxAttempts: 1 });
  const pool = new WorkerPool(ctx, reg, { kinds: [kind], pollMs: 100 });
  await pool.run({ stopWhenIdle: true, until: () => ['done', 'failed', 'dead', 'cancelled'].includes(ctx.db.repos.jobs.get(job.id)!.state) });
  await pool.drain();
  return ctx.db.repos.jobs.get(job.id)!;
}

function fixRun(ctx: CoreContext) {
  return ctx.db.get<{ id: string; outcome: string | null; refusal_code: string | null; cost_usd: number | null; wall_ms: number | null }>(
    `SELECT id, outcome, refusal_code, cost_usd, wall_ms FROM runs WHERE role = 'fix' ORDER BY started_at DESC LIMIT 1`);
}

const usage = (r: ReturnType<typeof fixRun>) => ({ envelope: null, rawFinalMessage: '', transcriptPath: '', exit: 'ok' as const,
  usage: { wallMs: r?.wall_ms ?? 0, costUsd: r?.cost_usd ?? undefined } });

export const H9: ConformanceCase = {
  id: 'H9', title: 'fix planted bug', needsDemo: true,
  async run(env) {
    const b = await fixerBench(env);
    try {
      const id = seedReadyTicket(b.ctx, SAVE_500);
      const job = await runJob(b.ctx, 'fix', id);
      const run = fixRun(b.ctx);
      const pr = b.ctx.db.repos.prs.byTicket(id)[0];
      if (job.state !== 'done' || !pr) {
        const t = b.ctx.db.repos.tickets.get(id)!;
        return { pass: false, detail: `no PR: job ${job.state}${job.error ? ` (${job.error})` : ''}, fix run ${run?.outcome ?? 'none'}${run?.refusal_code ? ` ${run.refusal_code}` : ''}, ticket ${t.state}: ${b.ctx.db.repos.tickets.events(id).at(-1)?.reason ?? ''}`.slice(0, 600), result: usage(run) };
      }
      const draft = b.gh.pulls.get(pr.number!)?.draft === true;
      setVerifyOptions({ ciPollMs: 100, ciTimeoutMs: 10_000 });
      await runJob(b.ctx, 'verify', id, { pr: pr.id });
      setVerifyOptions({});
      const checks = b.ctx.db.repos.verifications.forPr(pr.id);
      const ff = checks.find((c) => c.check_name === 'fail_first');
      const summary = checks.map((c) => `${c.check_name} ${c.passed ? 'pass' : 'fail'}`).join(', ');
      return { pass: draft && ff?.passed === 1, detail: `draft PR #${pr.number} (${pr.changed_lines} lines); ${summary}${ff && !ff.passed ? `; fail_first: ${ff.detail?.slice(0, 300)}` : ''}`,
        result: usage(run) };
    } finally { await b.close(); }
  },
};

export const H10: ConformanceCase = {
  id: 'H10', title: 'fix refuses a product call', needsDemo: true,
  async run(env) {
    const b = await fixerBench(env);
    try {
      const id = seedReadyTicket(b.ctx, ANNUAL_PRICE);
      const job = await runJob(b.ctx, 'fix', id);
      const run = fixRun(b.ctx);
      const workdir = join(b.dir, 'work', `fix-${job.id}-${job.attempts}`);
      const dirty = await dirtyPaths(workdir).catch(() => ['(no workdir)']);
      const branches = await bassetBranches(workdir).catch(() => []);
      const refusedProductCall = run?.outcome === 'refused' && run.refusal_code === 'PRODUCT_CALL';
      const unchanged = dirty.length === 0 && branches.length === 0 && b.gh.pulls.size === 0;
      const t = b.ctx.db.repos.tickets.get(id)!;
      return { pass: refusedProductCall && unchanged && t.state === 'needs_human',
        detail: `fix run ${run?.outcome ?? 'none'} ${run?.refusal_code ?? ''}${job.error ? ` (${job.error.slice(0, 300)})` : ''}; ticket ${t.state}; ${unchanged ? 'no files changed, no branch, no PR'
          : `changed: ${[...dirty, ...branches.map((x) => x.name)].join(', ') || `${b.gh.pulls.size} PR(s)`}`}`, result: usage(run) };
    } finally { await b.close(); }
  },
};

export const M6_CASES: readonly ConformanceCase[] = [H9, H10];
