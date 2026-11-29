// The verify job's code checks (technical design, "Fixer verification"), run from clean clones the
// fixer never touched. The verifier never edits the branch and never sees the fixer's transcript.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EffectiveFix } from '../codehost.ts';
import type { CodeHost } from '@basset/plugin-api';
import type { CommandRunner } from '../commands.ts';
import type { BassetConfig } from '../config/schema.ts';
import { changes, cloneAt, git, showFile, unifiedDiff, type FileChange, type GitRemote } from '../git.ts';
import { isLockfile, noWeakenedTests, parseUnifiedDiff, scope, type CheckOutcome } from './diff.ts';
import { matchesAny } from './glob.ts';
import type { ReproOutcome } from './repro.ts';

export const CODE_CHECKS = ['no_weakened_tests', 'scope', 'fail_first', 'suite', 'ci', 'repro_gone'] as const;
export type CheckName = (typeof CODE_CHECKS)[number] | 'review_pr';

export interface CheckResult { name: CheckName; passed: boolean; skipped: boolean; detail: string }

export const CI_TIMEOUT_MS = 60 * 60_000;

export interface VerifyEnv {
  config: BassetConfig;
  fix: EffectiveFix;
  commands: CommandRunner;
  remote: GitRemote;
  host: CodeHost;
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  /** An empty directory for this verification's clones. */
  workRoot: string;
  signal: AbortSignal;
  /** Runs the ticket's repro against a preview URL. */
  repro: (previewUrl: string) => Promise<ReproOutcome>;
  ciPollMs?: number;
  ciTimeoutMs?: number;
  commandTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
export const singleTestCmd = (tpl: string, file: string) => tpl.split('{file}').join(quote(file));

const tail = (s: string, n = 1500) => (s.length > n ? `…${s.slice(-n)}` : s);

/** Test files the PR adds or changes (by fix.test_globs). */
export function changedTestFiles(cs: FileChange[], globs: readonly string[]): string[] {
  return cs.filter((c) => c.status !== 'D' && matchesAny(globs, c.path)).map((c) => c.path);
}

async function setup(env: VerifyEnv, dir: string): Promise<CheckOutcome> {
  const cmd = env.fix.repo.workdir_setup;
  if (!cmd) return { passed: true, detail: 'no workdir_setup' };
  const r = await env.commands.run({ phase: 'setup', image: 'verify', cmd, cwd: dir, timeoutMs: env.commandTimeoutMs ?? 20 * 60_000, signal: env.signal });
  return r.exit === 0 ? { passed: true, detail: 'setup ok' } : { passed: false, detail: `workdir_setup failed (exit ${r.exit}${r.timedOut ? ', timed out' : ''}):\n${tail(r.output)}` };
}

const check = (env: VerifyEnv, cmd: string, cwd: string) =>
  env.commands.run({ phase: 'check', image: 'verify', cmd, cwd, timeoutMs: env.commandTimeoutMs ?? 30 * 60_000, signal: env.signal });

/**
 * fail_first: for each new or changed test file, single_test_cmd on base_sha with the PR's test
 * files copied in (must fail), then on head (must pass) (design addendum 25).
 */
async function failFirst(env: VerifyEnv, headDir: string, files: string[]): Promise<CheckOutcome> {
  if (!files.length) return { passed: false, detail: 'the PR adds or changes no test file (by fix.test_globs)' };
  const baseDir = join(env.workRoot, 'base');
  await git(env.workRoot, ['clone', '--quiet', '--no-hardlinks', headDir, baseDir]);
  await git(baseDir, ['checkout', '--quiet', '--detach', env.baseSha]);
  const s = await setup(env, baseDir);
  if (!s.passed) return { passed: false, detail: `on base: ${s.detail}` };
  for (const f of files) {
    const content = await showFile(headDir, env.headSha, f);
    if (content === null) continue;
    mkdirSync(dirname(join(baseDir, f)), { recursive: true });
    writeFileSync(join(baseDir, f), content);
  }
  const lines: string[] = [];
  let ok = true;
  for (const f of files) {
    const onBase = await check(env, singleTestCmd(env.fix.single_test_cmd, f), baseDir);
    const onHead = await check(env, singleTestCmd(env.fix.single_test_cmd, f), headDir);
    const good = onBase.exit !== 0 && !onBase.timedOut && onHead.exit === 0;
    ok &&= good;
    lines.push(`${f}: base ${onBase.exit === 0 ? 'passes' : onBase.timedOut ? 'timed out' : 'fails'}, head ${onHead.exit === 0 ? 'passes' : 'fails'}${good ? '' : ' (needs: fails on base, passes on head)'}`);
    if (!good) lines.push(tail(onBase.exit === 0 ? onBase.output : onHead.output, 800));
  }
  return { passed: ok, detail: lines.join('\n') };
}

async function ci(env: VerifyEnv): Promise<CheckOutcome> {
  const deadline = Date.now() + (env.ciTimeoutMs ?? CI_TIMEOUT_MS);
  const sleep = env.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    const s = await env.host.getStatus(env.repo, env.prNumber);
    if (s.checks === 'passed') return { passed: true, detail: 'required checks passed (none required counts as passed)' };
    if (s.checks === 'failed') return { passed: false, detail: 'a required check failed' };
    if (Date.now() >= deadline || env.signal.aborted) return { passed: false, detail: `required checks still pending after ${Math.round((env.ciTimeoutMs ?? CI_TIMEOUT_MS) / 60_000)} min` };
    await sleep(env.ciPollMs ?? 30_000);
  }
}

async function reproGone(env: VerifyEnv): Promise<CheckResult> {
  const tpl = env.fix.preview_url_template;
  if (!tpl) return { name: 'repro_gone', passed: true, skipped: true, detail: 'skipped: no preview (fix.preview_url_template is not set)' };
  const url = tpl.split('{number}').join(String(env.prNumber));
  const r = await env.repro(url);
  if (r.status === 'unavailable') return { name: 'repro_gone', passed: true, skipped: true, detail: `skipped: ${r.output}` };
  return { name: 'repro_gone', passed: r.status === 'gone', skipped: false,
    detail: r.status === 'gone' ? `repro no longer shows the bug on ${url}` : r.status === 'present' ? `bug still present on ${url}` : `repro errored on ${url}:\n${tail(r.output, 800)}` };
}

/** Runs every code check. The head clone is fresh; base is cloned from it for fail_first. */
export async function runChecks(env: VerifyEnv): Promise<CheckResult[]> {
  const headDir = join(env.workRoot, 'head');
  if (existsSync(headDir)) throw new Error(`verify workdir is not fresh: ${headDir}`);
  await cloneAt(env.remote, headDir, env.headSha);
  const cs = await changes(headDir, env.baseSha, env.headSha);
  const diff = parseUnifiedDiff(await unifiedDiff(headDir, env.baseSha, env.headSha));
  const results: CheckResult[] = [];
  const add = (name: CheckName, o: CheckOutcome) => results.push({ name, passed: o.passed, skipped: false, detail: o.detail });

  add('no_weakened_tests', noWeakenedTests(cs, diff, env.fix.test_globs));
  const lockfiles = await Promise.all(cs.filter((c) => isLockfile(c.path)).map(async (c) => ({
    path: c.path, base: await showFile(headDir, env.baseSha, c.oldPath ?? c.path), head: c.status === 'D' ? null : await showFile(headDir, env.headSha, c.path) })));
  add('scope', scope({ changes: cs, forbiddenPaths: env.fix.forbidden_paths, maxChangedLines: env.fix.max_changed_lines, lockfiles }));

  const s = await setup(env, headDir);
  if (!s.passed) {
    add('fail_first', { passed: false, detail: `on head: ${s.detail}` });
    add('suite', { passed: false, detail: s.detail });
  } else {
    add('fail_first', await failFirst(env, headDir, changedTestFiles(cs, env.fix.test_globs)));
    const suite = await check(env, env.fix.test_cmd, headDir);
    add('suite', suite.exit === 0 ? { passed: true, detail: `${env.fix.test_cmd}: exit 0` }
      : { passed: false, detail: `${env.fix.test_cmd}: exit ${suite.exit}${suite.timedOut ? ' (timed out)' : ''}\n${tail(suite.output)}` });
  }
  add('ci', await ci(env));
  results.push(await reproGone(env));
  return results;
}
