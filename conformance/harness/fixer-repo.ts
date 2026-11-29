// Builds the repository the fixer works on in CI and in H9/H10 (design addendum 21): the demo app's
// source without its answer key (Playwright bug tests, expected.yaml, product context, and every
// comment naming a planted bug or decoy), plus fixtures/fixer-repo/overlay (a bun unit suite that
// passes while the bugs are present). It is committed on main and cloned into a bare origin.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

export const FIXTURES = join(import.meta.dirname, '..', '..', 'fixtures');
export const DEMO_APP = join(FIXTURES, 'demo-app');
export const OVERLAY = join(FIXTURES, 'fixer-repo', 'overlay');
/** The demo app's installed node_modules (bun install at the workspace root): CI links it into checkouts instead of installing (offline). */
export const WORKSPACE_NODE_MODULES = join(DEMO_APP, 'node_modules');

const EXCLUDE = new Set(['tests', 'expected.yaml', 'playwright.config.ts', 'product-context', 'node_modules', '.next', 'next-env.d.ts',
  'test-results', 'playwright-report', 'package.json', 'tsconfig.tsbuildinfo']);

const ANSWER = /planted|decoy|expected\.yaml/i;

/** Removes comment blocks (runs of // lines, and {/* ... *\/} JSX comments) that name a planted bug or decoy. */
export function stripAnswers(src: string): string {
  const lines = src.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    const t = lines[i]!.trim();
    if (t.startsWith('//')) {
      let j = i;
      while (j < lines.length && lines[j]!.trim().startsWith('//')) j++;
      const block = lines.slice(i, j);
      if (!ANSWER.test(block.join('\n'))) out.push(...block);
      i = j;
      continue;
    }
    if (t.startsWith('{/*')) {
      let j = i;
      while (j < lines.length && !lines[j]!.includes('*/}')) j++;
      const block = lines.slice(i, j + 1);
      if (!ANSWER.test(block.join('\n'))) out.push(...block);
      i = j + 1;
      continue;
    }
    out.push(lines[i]!.replace(/ with planted bugs/gi, ''));
    i++;
  }
  return out.join('\n');
}

function copySource(from: string, to: string): void {
  for (const name of readdirSync(from)) {
    if (EXCLUDE.has(name)) continue;
    const src = join(from, name);
    const dst = join(to, name);
    if (statSync(src).isDirectory()) { mkdirSync(dst, { recursive: true }); copySource(src, dst); continue; }
    if (/\.(tsx?|mjs|js)$/.test(name)) writeFileSync(dst, stripAnswers(readFileSync(src, 'utf8')));
    else cpSync(src, dst);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@localhost', GIT_CONFIG_NOSYSTEM: '1' } }).trim();

export interface FixerRepo {
  root: string;
  /** The bare repository (the code host's git remote). */
  origin: string;
  /** main's head commit. */
  baseSha: string;
  /** Setup command that links the workspace's node_modules (offline, for CI). */
  linkSetup: string;
  cleanup(): void;
}

export function buildFixerRepo(dir?: string): FixerRepo {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'basset-fixer-repo-'));
  const src = join(root, 'src');
  mkdirSync(src, { recursive: true });
  copySource(DEMO_APP, src);
  cpSync(OVERLAY, src, { recursive: true });
  const leaks = findAnswers(src);
  if (leaks.length) throw new Error(`fixer repo would leak answers: ${leaks.join(', ')}`);
  git(src, 'init', '--quiet', '-b', 'main');
  git(src, 'add', '-A');
  git(src, 'commit', '--quiet', '-m', 'Demo app');
  const origin = join(root, 'origin.git');
  git(root, 'clone', '--quiet', '--bare', src, origin);
  return { root, origin, baseSha: git(origin, 'rev-parse', 'main'), linkSetup: `ln -sfn '${WORKSPACE_NODE_MODULES}' node_modules`,
    cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Files under `dir` that still mention a planted bug, a decoy or the answer key. */
export function findAnswers(dir: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === '.git' || name === 'node_modules') continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (ANSWER.test(readFileSync(p, 'utf8'))) hits.push(relative(dir, p));
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}

/**
 * The fix for the save-500 ticket that H9's scripted fixer (and CI) applies: a test that fails on
 * base, and the smallest change that makes it pass.
 */
export const BIO_FIX = {
  test: { path: 'test/profile-bio-save.test.ts', content: `import { expect, test } from 'bun:test';
import { jsonRequest, signInAs } from './helpers.ts';

const route = await import('@/app/api/profile/bio/route');

test('saving the bio stores it', async () => {
  signInAs('u_member');
  const saved = await route.POST(jsonRequest('/api/profile/bio', { bio: 'Hello' }));
  expect(saved.status).toBe(200);
  expect(await (await route.GET()).json()).toEqual({ bio: 'Hello' });
});
` },
  route: { path: 'app/api/profile/bio/route.ts', from: `export async function POST() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json({ error: 'Internal Server Error' }, { status: 500 });
}`, to: `export async function POST(req: Request) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { bio } = (await req.json()) as { bio: string };
  store().bio.set(u.id, bio);
  return Response.json({ ok: true, bio });
}` },
};

/** Applies BIO_FIX in a checkout and commits it on `branch` (what a fixer would do). */
export function applyBioFix(dir: string, branch: string, o: { withTest?: boolean; withFix?: boolean } = {}): void {
  git(dir, 'checkout', '--quiet', '-B', branch);
  if (o.withTest ?? true) { mkdirSync(join(dir, 'test'), { recursive: true }); writeFileSync(join(dir, BIO_FIX.test.path), BIO_FIX.test.content); }
  if (o.withFix ?? true) {
    const p = join(dir, BIO_FIX.route.path);
    const src = readFileSync(p, 'utf8');
    if (!src.includes(BIO_FIX.route.from)) throw new Error('the bio route no longer matches BIO_FIX');
    writeFileSync(p, src.replace(BIO_FIX.route.from, BIO_FIX.route.to));
  }
  git(dir, 'add', '-A', '--', '.', ':!AGENTS.md', ':!CLAUDE.md', ':!GEMINI.md', ':!.basset');
  git(dir, 'commit', '--quiet', '-m', 'fix: save the profile bio');
}

/** Runs a git command in a checkout (for tests that script a fixer). */
export const gitIn = git;
