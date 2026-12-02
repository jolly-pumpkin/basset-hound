// Builds the repository the fixer works on in the demo: the demo app's source without its answer key
// (Playwright bug tests, expected.yaml, product context, comments that name a planted bug or decoy), plus
// overlay/ (a bun unit suite that passes while the bugs are present), committed on main with a bare origin.
//   bun fixtures/fixer-repo/build.ts .basset/fixer-repo   ->  .basset/fixer-repo/src (repo), .basset/fixer-repo/origin.git
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DEMO_APP = join(import.meta.dir, '..', 'demo-app');
const OVERLAY = join(import.meta.dir, 'overlay');
const EXCLUDE = new Set(['tests', 'expected.yaml', 'playwright.config.ts', 'product-context', 'node_modules', '.next', 'next-env.d.ts',
  'test-results', 'playwright-report', 'package.json', 'tsconfig.tsbuildinfo', 'AGENTS.md']);
const ANSWER = /planted|decoy|expected\.yaml|product.call|product-context|known.quirk/i;

/** Drops runs of // comment lines and {/* *\/} JSX comments that name a planted bug or decoy. */
export function stripAnswers(src: string): string {
  const lines = src.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    const t = lines[i]!.trim();
    const jsx = t.startsWith('{/*');
    if (!t.startsWith('//') && !jsx) { out.push(lines[i]!.replace(/ with planted bugs/gi, '')); i++; continue; }
    let j = i + 1;
    if (jsx) { j = i; while (j < lines.length && !lines[j]!.includes('*/}')) j++; j++; } else while (j < lines.length && lines[j]!.trim().startsWith('//')) j++;
    const block = lines.slice(i, j);
    if (!ANSWER.test(block.join('\n'))) out.push(...block);
    i = j;
  }
  return out.join('\n');
}

function copySource(from: string, to: string): void {
  for (const name of readdirSync(from)) {
    if (EXCLUDE.has(name)) continue;
    const src = join(from, name), dst = join(to, name);
    if (statSync(src).isDirectory()) { mkdirSync(dst, { recursive: true }); copySource(src, dst); continue; }
    if (/\.(tsx?|mjs|js)$/.test(name)) writeFileSync(dst, stripAnswers(readFileSync(src, 'utf8')));
    else cpSync(src, dst);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost' } }).trim();

export function buildFixerRepo(root: string): { src: string; origin: string } {
  rmSync(root, { recursive: true, force: true });
  const src = join(root, 'src'), origin = join(root, 'origin.git');
  mkdirSync(src, { recursive: true });
  copySource(DEMO_APP, src);
  cpSync(OVERLAY, src, { recursive: true });
  const leaks = spawnSync('grep', ['-rliE', ANSWER.source, '.'], { cwd: src, encoding: 'utf8' }).stdout.trim();
  if (leaks) throw new Error(`fixer repo would leak answers: ${leaks}`);
  git(src, 'init', '--quiet', '-b', 'main');
  git(src, 'add', '-A');
  git(src, 'commit', '--quiet', '-m', 'Demo app');
  git(root, 'clone', '--quiet', '--bare', src, origin);
  git(src, 'remote', 'add', 'origin', origin);
  git(src, 'fetch', '--quiet', 'origin');
  if (existsSync(join(DEMO_APP, 'node_modules'))) symlinkSync(join(DEMO_APP, 'node_modules'), join(src, 'node_modules'));
  return { src, origin };
}

if (import.meta.main) {
  const r = buildFixerRepo(resolve(process.argv[2] ?? '.basset/fixer-repo'));
  console.log(`repo ${r.src}\norigin ${r.origin}`);
}
