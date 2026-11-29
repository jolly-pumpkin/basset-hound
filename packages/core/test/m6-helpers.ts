// M6 test bench: the fixer repo (fixtures/fixer-repo) with a bare origin, the GitHub fake served
// over HTTP and backed by that origin (so the core's pushes and the fake's PRs agree), the real
// codehost-github plugin, and a scripted FakeHarness standing in for the fixer and the reviewer.
import { join } from 'node:path';
import type { JobSpec, ResultEnvelope } from '@basset/plugin-api';
import { FakeHarness, HarnessRegistry, type FakeScript } from '@basset/harness';
import { FakeGithub, serveFake } from '@basset/plugins-oss/testing';
import { applyBioFix, buildFixerRepo, gitIn, type FixerRepo } from '@basset/conformance/fixer-repo';
import {
  createContext, fixHandler, JobRegistry, parseConfig, reviseHandler, setVerifyOptions, syncHandler, tick, verifyHandler,
  type CoreContext,
} from '../src/index.ts';
import { classifyActor, minimalRaw, seedFinding, silentLog, testEnv, tmpDir } from './helpers.ts';

export const REPO = 'example-org/demo';

export interface Bench {
  ctx: CoreContext;
  gh: FakeGithub;
  repo: FixerRepo;
  fake: FakeHarness;
  cleanup: () => Promise<void>;
}

export async function bench(script: FakeScript, o: { fix?: Record<string, unknown>; config?: Record<string, unknown> } = {}): Promise<Bench> {
  const { dir, cleanup } = tmpDir();
  const repo = buildFixerRepo(join(dir, 'repo'));
  const gh = new FakeGithub(REPO, { gitDir: repo.origin });
  const srv = await serveFake(gh);
  const raw = {
    ...minimalRaw(), db: join(dir, 'basset.db'),
    harness: { default: 'fake' },
    fix: { repo: { url: `https://github.com/${REPO}`, default_branch: 'main', workdir_setup: repo.linkSetup },
      test_cmd: 'bun test', single_test_cmd: 'bun test {file}', ...o.fix },
    code_host: { plugin: 'codehost-github', options: { repo: REPO, token: '${GH_TOKEN}', api_url: srv.url, git_url: repo.origin } },
    ...o.config,
  };
  const config = parseConfig(raw, { ...testEnv, GH_TOKEN: 'test-token' }).config;
  const fake = new FakeHarness(script);
  const ctx = createContext(config, { log: silentLog(), runner: 'local', baseDir: dir, harnesses: new HarnessRegistry().register(fake) });
  setVerifyOptions({ ciPollMs: 10, ciTimeoutMs: 5_000 });
  return { ctx, gh, repo, fake, cleanup: async () => { setVerifyOptions({}); ctx.db.close(); await srv.close(); cleanup(); } };
}

/** A ticket a person approved (ready_to_fix). */
export function readyTicket(ctx: CoreContext, title = 'Saving the profile bio fails'): string {
  const actor = classifyActor(ctx);
  const t = ctx.board.create({ title, surface: 'ui', primaryFindingId: seedFinding(ctx) }, actor);
  ctx.board.transition(t.id, 'triage', actor);
  ctx.board.decide(t.id, 'approve', { actor: 'human:alice', reason: 'real bug', source: 'cli' });
  return t.id;
}

export const branchFor = (ticketId: string) => `basset/${ticketId}-bio`;

export function fixResult(branch: string | null, over: Record<string, unknown> = {}) {
  return { reproduced: true, repro_observation: 'POST /api/profile/bio answers 500', root_cause: 'The POST handler always returns 500.',
    files_changed: ['app/api/profile/bio/route.ts', 'test/profile-bio-save.test.ts'],
    tests_added: [{ file: 'test/profile-bio-save.test.ts', name: 'saving the bio stores it', failed_before: true, passes_after: true }],
    existing_tests_run: 'bun test', branch, pr_url: null, design_question: null, ...over };
}

export function done(spec: JobSpec, result: unknown, notes: string | null = null): ResultEnvelope<unknown> {
  return { schema_version: '1', role: spec.role, job_id: spec.jobId, outcome: 'done', refusal: null, result, notes_for_humans: notes };
}

export function refused(spec: JobSpec, code: string, reason = 'cannot fix this one'): ResultEnvelope<unknown> {
  return { schema_version: '1', role: spec.role, job_id: spec.jobId, outcome: 'refused', refusal: { code, reason }, result: null, notes_for_humans: null };
}

/** The ticket id a fix or revise job's prompt is about. */
export function ticketOf(spec: JobSpec): string {
  const m = /"id": "([^"]+)"/.exec(spec.input);
  if (!m) throw new Error('no ticket id in the prompt');
  return m[1]!;
}

/** A scripted fixer that applies the bio fix (test + route change) on the ticket's branch. */
export const goodFixer = (spec: JobSpec) => ({
  edits: (wd: string) => applyBioFix(wd, branchFor(ticketOf(spec))),
  envelope: done(spec, fixResult(branchFor(ticketOf(spec)))),
});

export function registry(...kinds: ('fix' | 'verify' | 'revise' | 'sync')[]): JobRegistry {
  const r = new JobRegistry();
  const all = { fix: fixHandler, verify: verifyHandler, revise: reviseHandler, sync: syncHandler };
  for (const k of kinds) r.register(all[k]);
  return r;
}

/** Runs queued work for the given kinds until idle. */
export const drain = (b: Bench, ...kinds: ('fix' | 'verify' | 'revise' | 'sync')[]) => tick(b.ctx, registry(...kinds), { pool: { pollMs: 20 } });

export const prOf = (ctx: CoreContext, ticketId: string) => ctx.db.repos.prs.byTicket(ticketId)[0];

export { gitIn };
