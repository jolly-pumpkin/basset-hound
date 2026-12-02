// The fixer's runner-side steps. Before the agent: take the oldest approved finding, mark it fixing, and make
// a git worktree on basset/fix-<id>. After: if the agent committed and did not refuse, rerun the tests, push the
// branch and open a draft PR. The agent never pushes and never sees a push token.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { renderCommand } from './runner.ts';

export interface FixerJob { findingId: number; worktree: string; branch: string; baseSha: string; runId: string; inputs: Record<string, string> }

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (cwd: string, ...args: string[]) => { try { return git(cwd, ...args); } catch { return null; } };
const sh = (cmd: string, cwd: string) => spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

export function prepareFixer(cfg: Config, store: Store, runId: string, log: (s: string) => void): FixerJob | null {
  const repo = cfg.repo;
  if (!repo) throw new Error('the fixer needs repo: in basset.yaml');
  const f = store.list({ status: 'approved', limit: 1 })[0];
  if (!f) { log('no approved findings; skipping'); return null; }
  store.setStatus(f.id, 'fixing', { actor: 'runner', reason: `run ${runId}` });
  try {
    if (tryGit(repo.path, 'fetch', '--quiet', repo.remote, repo.base) === null) log(`could not fetch ${repo.remote}/${repo.base}; using the local ${repo.base}`);
    const baseRef = tryGit(repo.path, 'rev-parse', '--verify', '--quiet', `${repo.remote}/${repo.base}`) ? `${repo.remote}/${repo.base}` : repo.base;
    const branch = `basset/fix-${f.id}`;
    const worktree = join(cfg.state_dir, 'worktrees', `fix-${f.id}`);
    mkdirSync(join(cfg.state_dir, 'worktrees'), { recursive: true });
    if (existsSync(worktree)) tryGit(repo.path, 'worktree', 'remove', '--force', worktree);
    tryGit(repo.path, 'worktree', 'prune');
    git(repo.path, 'worktree', 'add', '--quiet', '-B', branch, worktree, baseRef);
    if (repo.setup_command) {
      const r = sh(repo.setup_command, worktree);
      if (r.status !== 0) throw new Error(`setup_command failed: ${(r.stderr || r.stdout).slice(-500)}`);
    }
    const note = store.verdicts(f.id).filter((v) => v.actor === 'human' && v.to_status === 'approved').at(-1)?.reason;
    return {
      findingId: f.id, worktree, branch, runId, baseSha: git(worktree, 'rev-parse', 'HEAD'),
      inputs: {
        finding_id: String(f.id), finding: JSON.stringify({ ...f, reviewer_note: note ?? null }, null, 1),
        test_command: repo.test_command, worktree, branch, base: repo.base,
      },
    };
  } catch (e) {
    store.setStatus(f.id, 'approved', { actor: 'runner', reason: `fixer setup failed: ${(e as Error).message}` });
    throw e;
  }
}

function cleanup(cfg: Config, job: FixerJob, dropBranch: boolean): void {
  tryGit(cfg.repo!.path, 'worktree', 'remove', '--force', job.worktree);
  if (dropBranch) tryGit(cfg.repo!.path, 'branch', '-D', job.branch);
}

/** The run was stopped: the finding goes back to approved and the worktree and branch are dropped. */
export function abortFixer(cfg: Config, store: Store, job: FixerJob, reason: string): void {
  if (store.get(job.findingId)!.status === 'fixing') store.setStatus(job.findingId, 'approved', { actor: 'runner', reason });
  cleanup(cfg, job, true);
}

export async function finishFixer(cfg: Config, store: Store, job: FixerJob, r: { status: string; summary: string },
  log: (s: string) => void): Promise<{ status: string; summary: string }> {
  const repo = cfg.repo!;
  const refuse = (reason: string, status = 'refused') => {
    if (store.get(job.findingId)!.status === 'fixing') store.setStatus(job.findingId, 'refused', { actor: 'runner', reason });
    cleanup(cfg, job, true);
    return { status, summary: r.summary === reason ? reason : `${r.summary} (${reason})` };
  };
  const f = store.get(job.findingId)!;
  if (f.status === 'refused') { cleanup(cfg, job, true); return { status: 'refused', summary: r.summary }; }
  if (r.status !== 'ok') return refuse(`agent reported ${r.status}: ${r.summary}`, r.status);
  const commits = Number(tryGit(job.worktree, 'rev-list', '--count', `${job.baseSha}..HEAD`) ?? 0);
  if (!commits) return refuse('the fixer made no commits', 'error');
  const tests = sh(repo.test_command, job.worktree);
  if (tests.status !== 0) return refuse(`tests fail on the fix branch: ${(tests.stdout + tests.stderr).slice(-300)}`, 'error');

  try {
    git(job.worktree, 'push', '--quiet', '-u', '--force-with-lease', repo.remote, `${job.branch}:${job.branch}`);
    const bodyFile = join(cfg.state_dir, 'runs', job.runId, 'pr-body.md');
    writeFileSync(bodyFile, [`Fixes Basset finding #${f.id}: ${f.title}`, '', `**URL:** ${f.url}`, '', '**Steps**',
      ...f.steps.map((s, i) => `${i + 1}. ${s}`), '', ...(f.expected ? [`**Expected:** ${f.expected}`, ''] : []), `**Actual:** ${f.actual}`, '',
      `**Fixer summary:** ${r.summary}`, '', `Opened by \`basset run fixer\` (run ${job.runId}). A test that failed before the fix is included.`].join('\n'));
    const pr = sh(renderCommand(repo.pr_command, { base: repo.base, branch: job.branch, title: `Fix #${f.id}: ${f.title}`, body_file: bodyFile, args: '' }), job.worktree);
    if (pr.status !== 0) throw new Error(`pr_command failed: ${(pr.stderr || pr.stdout).trim().slice(-300)}`);
    const url = pr.stdout.match(/https?:\/\/\S+/g)?.at(-1) ?? `${repo.remote}/${job.branch}`;
    store.setStatus(f.id, 'pr_open', { actor: 'runner', reason: `run ${job.runId}`, prUrl: url });
    cleanup(cfg, job, false);
    return { status: 'ok', summary: `${r.summary} PR: ${url}` };
  } catch (e) {
    log((e as Error).message);
    store.setStatus(f.id, 'refused', { actor: 'runner', reason: `branch ${job.branch} committed but not published: ${(e as Error).message}` });
    cleanup(cfg, job, false);
    return { status: 'error', summary: `${r.summary} (not published: ${(e as Error).message})` };
  }
}
