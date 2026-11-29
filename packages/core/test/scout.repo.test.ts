// The optional repo scout (design M6 line; addendum 33) on the fixer repo: the scout.repo
// sub-template proposes install, start and test commands; code runs each before it becomes an
// active repo_setup fact. Commands citing files the repo does not have are rejected; a failing
// command stays proposed; config values still win, and null ones fall back to verified facts.
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { doneEnvelope } from '@basset/harness';
import { Facts, fixConfig, runRepoScout, type JobContext } from '../src/index.ts';
import { bench, type Bench } from './m6-helpers.ts';

let b: Bench | null = null;
afterEach(async () => { await b?.cleanup(); b = null; });

const PORT = 41_000 + Math.floor(Math.random() * 900);

function scoutRepo(over: Record<string, unknown> = {}) {
  return (spec: JobSpec) => ({
    envelope: doneEnvelope(spec, {
      install: { cmd: (spec.input.match(/"install":"([^"]+)"/)?.[1]) ?? 'true', sources: ['package.json'] },
      start: { cmd: `bun -e 'Bun.serve({ port: ${PORT}, fetch: () => new Response("ok") }); setTimeout(() => {}, 1e9)'`, ready_url: `http://localhost:${PORT}/`, sources: ['package.json'] },
      test: { cmd: 'bun test', sources: ['package.json', 'test/users.test.ts'] },
      single_test: { cmd: 'bun test {file}', sample_file: 'test/users.test.ts', sources: ['README.md'] },
      changed_since_known: [],
      ...over,
    }),
  });
}

const jc = (bb: Bench): JobContext => {
  const { job } = bb.ctx.queue.enqueue({ kind: 'scout.refresh', dedupeKey: `r:${Math.random()}`, createdBy: 'test' });
  return { ...bb.ctx, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal };
};

describe('repo scout', () => {
  it('verifies install, start, test and single-test commands in the checkout before they go active', async () => {
    b = await bench(scoutRepo(), { fix: { test_cmd: null, single_test_cmd: null }, config: { scout: { repo_scout: true } } });
    // The install the scout proposes here is the bench's own link step (the fixer repo needs no registry).
    const linked = b.repo.linkSetup;
    const s = await runRepoScout(jc(b), { reason: 'test' });
    expect(s.rejected).toEqual([]);
    const facts = new Facts(b.ctx.db).active(null, ['repo_setup']);
    expect(facts.map((f) => f.key).sort()).toEqual(['repo:install', 'repo:single_test', 'repo:start', 'repo:test']);
    expect(b.fake.calls[0]!.resultSchema.title).toBe('scout.repo');
    expect(b.fake.calls[0]!.sandboxImage).toBe('fix');
    const fix = fixConfig(b.ctx.config, b.ctx.db);
    expect(fix).toMatchObject({ test_cmd: 'bun test', single_test_cmd: 'bun test {file}', repo: { workdir_setup: linked } });
  }, 120_000);

  it('rejects commands citing files the repo lacks; a failing command stays proposed; config values win', async () => {
    b = await bench(scoutRepo({
      test: { cmd: 'bun test --definitely-not-a-flag-xyz test/nope.test.ts', sources: ['package.json'] },
      single_test: { cmd: 'bun test {file}', sample_file: 'test/users.test.ts', sources: ['docs/missing.md'] },
    }), { fix: { test_cmd: 'bun test', single_test_cmd: 'bun test {file}' }, config: { scout: { repo_scout: true } } });
    const s = await runRepoScout(jc(b), {});
    expect(s.rejected.map((r) => r.what)).toEqual(['repo:single_test']);
    expect(s.unverified.map((u) => u.key)).toEqual(['repo:test']);
    expect(new Facts(b.ctx.db).list({ status: 'proposed' }).map((f) => f.key)).toEqual(['repo:test']);
    expect(fixConfig(b.ctx.config, b.ctx.db).test_cmd).toBe('bun test');
  }, 120_000);
});
