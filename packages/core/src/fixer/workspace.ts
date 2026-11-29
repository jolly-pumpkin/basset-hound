// What fix and revise share: a fresh checkout of the target repo with the harness's files kept out
// of git, the setup phase, the role's slots, and the core's checks on the agent's commits before
// anything is pushed (design addenda 23, 28, 29). The agent never pushes and never holds a token.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ToolRefusal } from '@basset/mcp-server';
import { dataDir } from '../agent.ts';
import { esc, findingFields } from '../classify/inputs.ts';
import { LocalCommandRunner } from '../commands.ts';
import { fixConfig } from '../codehost.ts';
import type { BassetConfig } from '../config/schema.ts';
import type { TicketRow } from '../db/rows.ts';
import { changes, cloneAt, git, showFile, type FileChange, type GitRemote } from '../git.ts';
import type { JobContext } from '../jobs/types.ts';
import type { RunHandlers } from '../mcp.ts';
import { isLockfile, scope, type ScopeOutcome } from '../verify/diff.ts';
import { runTicketRepro } from '../verify/repro.ts';

/** Files the harness adapter writes into the workdir (instructions, MCP config, a login copy). */
export const HARNESS_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;
export const HARNESS_DIR = '.basset';

export const commandsOf = (ctx: JobContext) => ctx.commands ?? new LocalCommandRunner();

/** A fresh directory for one job attempt. */
export function jobDir(ctx: JobContext, label: string): string {
  const dir = join(dataDir(ctx.config), 'work', `${label}-${ctx.job.id}-${ctx.job.attempts}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, '..'), { recursive: true });
  return dir;
}

export interface Checkout { dir: string; baseSha: string; repoRules: string }

/**
 * Clones the repo at `ref` into `dir`, reads its own agent instructions (for <repo_rules>), keeps the
 * harness's files out of git, sets a commit identity for the agent, and runs the setup phase.
 */
export async function checkout(ctx: JobContext, remote: GitRemote, dir: string, ref: string, branch: string | null = null): Promise<Checkout> {
  const fix = fixConfig(ctx.config, ctx.db);
  const baseSha = await cloneAt(remote, dir, ref);
  if (branch) await git(dir, ['checkout', '--quiet', '-B', branch, baseSha]);
  const rules = HARNESS_FILES.filter((f) => f !== 'GEMINI.md').map((f) => existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim() : '')
    .filter(Boolean).join('\n\n');
  appendFileSync(join(dir, '.git', 'info', 'exclude'), `\n# Basset: harness files\n/${HARNESS_DIR}/\n${HARNESS_FILES.map((f) => `/${f}`).join('\n')}\n`);
  await git(dir, ['config', 'user.name', 'Basset']);
  await git(dir, ['config', 'user.email', 'basset@localhost']);
  await git(dir, ['remote', 'remove', 'origin'], { allowFail: true });       // the agent has no remote to push to
  if (fix.repo.workdir_setup) {
    const r = await commandsOf(ctx).run({ phase: 'setup', image: 'fix', cmd: fix.repo.workdir_setup, cwd: dir, timeoutMs: 20 * 60_000, signal: ctx.signal });
    if (r.exit !== 0) throw new Error(`fix.repo.workdir_setup failed (exit ${r.exit}): ${r.output.slice(-800)}`);
  }
  return { dir, baseSha, repoRules: rules };
}

/** The ticket as the fixer's <ticket> slot names it: repro steps, expected, observed, evidence summaries, severity. */
export function ticketJson(ctx: JobContext, t: TicketRow): string {
  const f = ctx.db.repos.findings.get(t.primary_finding_id);
  const fields = f ? findingFields(ctx.db, f, t.id) : null;
  return esc(JSON.stringify({
    id: t.id, title: t.title, severity: t.severity, surface: t.surface, route: fields?.route ?? null,
    repro_steps: fields?.repro_steps ?? null, expected: fields?.expected ?? null, observed: fields?.observed ?? null,
    evidence: fields?.evidence ?? [],
  }, null, 2));
}

/** Slots of prompts/fix.md (revise adds review_comments), named exactly as the template names them. */
export function fixSlots(ctx: JobContext, t: TicketRow, repoRules: string): Record<string, string> {
  const fix = fixConfig(ctx.config, ctx.db);
  const script = t.repro_script_uri && existsSync(t.repro_script_uri) ? readFileSync(t.repro_script_uri, 'utf8') : null;
  return {
    ticket_json: ticketJson(ctx, t),
    playwright_script_or_null: script === null ? 'null' : esc(script),
    'AGENTS.md / CLAUDE.md content': esc(repoRules),
    200: String(fix.max_changed_lines),
    '.github/**, infra/**, migrations/**, **/secrets*': esc(fix.forbidden_paths.join(', ')).replace(/"/g, '&quot;'),
  };
}

/** The MCP repo.repro backend: the ticket's own repro, against the target (design addendum 27). */
export function reproHandlers(ctx: JobContext, t: TicketRow): RunHandlers {
  return {
    'repo.repro': async (args, claims) => {
      if (args.ticket_id !== t.id) throw new ToolRefusal('out_of_scope', `this run may only reproduce ticket ${t.id}`);
      const r = await runTicketRepro(ctx, t, ctx.config.target.base_url, claims.runId);
      return { status: r.status, output: r.output.slice(-4000) };
    },
  };
}

export interface WorkInspection {
  branch: string;
  headSha: string;
  changes: FileChange[];
  scope: ScopeOutcome;
  /** Why the core will not push this work; null when it may. */
  problem: { code: 'FORBIDDEN_AREA' | 'TOO_LARGE' | 'NO_COMMITS' | 'BRANCH' | 'HARNESS_FILES' | 'HISTORY'; detail: string } | null;
}

/**
 * The core's checks on the agent's commits before a push: a basset/* branch for this ticket,
 * commits ahead of base (descending from `mustContain` for a revise), no harness files, and scope
 * (forbidden paths, max lines, no new dependency).
 */
export async function inspectWork(ctx: JobContext, dir: string, o: { baseSha: string; branch: string | null; ticketId: string;
  mustContain?: string }): Promise<WorkInspection> {
  const fix = fixConfig(ctx.config, ctx.db);
  const empty = (code: NonNullable<WorkInspection['problem']>['code'], detail: string, branch = o.branch ?? '', headSha = o.baseSha): WorkInspection =>
    ({ branch, headSha, changes: [], scope: { passed: true, detail: '', changedLines: 0, code: null }, problem: { code, detail } });
  const branch = o.branch;
  if (!branch) return empty('BRANCH', 'the fixer named no branch');
  if (!/^basset\/[A-Za-z0-9._/-]+$/.test(branch) || !branch.toLowerCase().includes(o.ticketId.toLowerCase())) {
    return empty('BRANCH', `branch '${branch}' is not basset/<ticket-id>-<slug> for ticket ${o.ticketId}`);
  }
  const head = await git(dir, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { allowFail: true });
  if (head.code !== 0) return empty('BRANCH', `branch '${branch}' does not exist in the checkout`);
  const headSha = head.out.trim();
  if (headSha === o.baseSha || (o.mustContain && headSha === o.mustContain)) return empty('NO_COMMITS', 'no new commits on the branch', branch, headSha);
  const anc = await git(dir, ['merge-base', '--is-ancestor', o.mustContain ?? o.baseSha, headSha], { allowFail: true });
  if (anc.code !== 0) return empty('HISTORY', `the branch does not build on ${(o.mustContain ?? o.baseSha).slice(0, 12)} (history was rewritten)`, branch, headSha);
  const cs = await changes(dir, o.baseSha, headSha);
  const harness = cs.filter((c) => [c.path, c.oldPath].some((p) => p !== null && ((HARNESS_FILES as readonly string[]).includes(p) || p === HARNESS_DIR || p.startsWith(`${HARNESS_DIR}/`))));
  const lockfiles = await Promise.all(cs.filter((c) => isLockfile(c.path)).map(async (c) => ({
    path: c.path, base: await showFile(dir, o.baseSha, c.oldPath ?? c.path), head: c.status === 'D' ? null : await showFile(dir, headSha, c.path) })));
  const sc = scope({ changes: cs, forbiddenPaths: fix.forbidden_paths, maxChangedLines: fix.max_changed_lines, lockfiles });
  let problem: WorkInspection['problem'] = null;
  if (harness.length) problem = { code: 'HARNESS_FILES', detail: `commits touch harness files: ${harness.map((c) => c.path).join(', ')}` };
  else if (!sc.passed) problem = { code: sc.code ?? 'FORBIDDEN_AREA', detail: sc.detail };
  return { branch, headSha, changes: cs, scope: sc, problem };
}

/** The PR body, following prompts/fix.md's <pr_body> headings, built from the fixer's result. */
export function prBody(t: TicketRow, r: { root_cause: string | null; files_changed: string[]; tests_added: { file: string; name: string;
  failed_before: boolean; passes_after: boolean }[]; existing_tests_run: string | null }, notes: string | null, evidence: string[]): string {
  return [
    '## Bug', `${t.title} (Basset ticket ${t.id}, severity ${t.severity ?? 'unset'})`,
    '## Root cause', r.root_cause ?? '(not stated)',
    '## Fix', r.files_changed.length ? r.files_changed.map((f) => `- \`${f}\``).join('\n') : '(no files listed)',
    '## Test', r.tests_added.length ? r.tests_added.map((x) => `- \`${x.file}\`: ${x.name} (fixer reports: failed before ${x.failed_before ? 'yes' : 'no'}, passes after ${x.passes_after ? 'yes' : 'no'})`).join('\n') : '(no tests listed)',
    ...(r.existing_tests_run ? [`Existing tests run: ${r.existing_tests_run}`] : []),
    '## Evidence', evidence.length ? evidence.map((e) => `- ${e}`).join('\n') : '(none)',
    ...(notes ? ['## Notes from the fixer', notes] : []),
    '', '_Opened by Basset. Its own claims carry no weight: an independent verification follows as a comment._',
  ].join('\n');
}

export type FixConfig = NonNullable<BassetConfig['fix']>;
