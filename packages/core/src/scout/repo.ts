// The optional repo scout (technical design, "Optional repo scout (M6)"; design addendum 33). In a
// fresh checkout of the target repo, the scout.repo sub-template proposes how to install, start and
// test the app; code then runs each command in the sandbox before it becomes an active repo_setup
// fact. Config values (fix.repo.workdir_setup, fix.test_cmd, fix.single_test_cmd) still win.
import { appendFileSync, existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { ScoutRepoResult } from '@basset/prompts';
import { runRole } from '../agent.ts';
import { codeHostFor, repoName } from '../codehost.ts';
import { Facts, type FactRow } from '../facts.ts';
import { cloneAt } from '../git.ts';
import { commandsOf, HARNESS_DIR, HARNESS_FILES, jobDir } from '../fixer/workspace.ts';
import { JobFailure, type JobContext } from '../jobs/types.ts';
import { singleTestCmd } from '../verify/checks.ts';
import { writeNotes } from './notes.ts';
import { iso } from '../clock.ts';

/** Harness built-ins the repo scout may use: reading the checkout only. */
export const REPO_SCOUT_TOOLS = ['Read', 'Glob', 'Grep', 'LS'];

export interface RepoScoutSummary {
  runId: string; outcome: string; refusal: string | null;
  activated: string[]; unverified: { key: string; detail: string }[]; rejected: { what: string; reason: string }[];
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A shell check that starts the app, waits for ready_url to answer 2xx (up to `secs`), then stops it. */
export function startCheck(cmd: string, readyUrl: string, secs = 120): string {
  return `(${cmd}) > /tmp/basset-start.log 2>&1 & pid=$!; ok=; i=0; while [ $i -lt ${Math.ceil(secs / 2)} ]; do `
    + `if curl -sf -o /dev/null ${sh(readyUrl)}; then ok=1; break; fi; i=$((i+1)); sleep 2; done; `
    + `kill $pid 2>/dev/null; tail -20 /tmp/basset-start.log; [ -n "$ok" ]`;
}

export async function runRepoScout(ctx: JobContext, o: { reason?: string | null } = {}): Promise<RepoScoutSummary> {
  const fix = ctx.config.fix;
  if (!fix) throw new JobFailure('the repo scout needs the fix section');
  if (!ctx.config.scout.repo_scout) throw new JobFailure('scout.repo_scout is off');
  const facts = new Facts(ctx.db, ctx.secrets ?? []);
  const host = await codeHostFor(ctx);
  const remote = await host.gitRemote(repoName(ctx.config));
  const dir = jobDir(ctx, 'repo-scout');
  await cloneAt(remote, dir, fix.repo.default_branch);
  appendFileSync(join(dir, '.git', 'info', 'exclude'), `\n/${HARNESS_DIR}/\n${HARNESS_FILES.map((f) => `/${f}`).join('\n')}\n`);
  const known = facts.active(null, ['repo_setup']).map((f) => ({ fact_key: f.key, value: JSON.parse(f.value) as unknown }));
  const res = await runRole(ctx, {
    role: 'scout', template: 'scout.repo', job: ctx.job, signal: ctx.signal, workdir: dir, sandboxImage: 'fix', accountRole: null,
    allowedTools: REPO_SCOUT_TOOLS,
    slots: {
      job_json: JSON.stringify({ job_id: ctx.job.id, repo: repoName(ctx.config), default_branch: fix.repo.default_branch, workdir: '.',
        config_sets: { install: fix.repo.workdir_setup, test: fix.test_cmd, single_test: fix.single_test_cmd } }),
      active_facts_for_role: JSON.stringify(known),
      refresh_reason: o.reason ?? 'none',
    },
  });
  const summary: RepoScoutSummary = { runId: res.runId, outcome: res.outcome, refusal: res.envelope?.refusal?.code ?? null, activated: [], unverified: [], rejected: [] };
  const r = res.envelope?.result as ScoutRepoResult | null | undefined;
  if (!r) return summary;

  const proposals: { key: string; value: Record<string, unknown>; sources: string[] }[] = [];
  if (r.install) proposals.push({ key: 'repo:install', value: { cmd: r.install.cmd }, sources: r.install.sources });
  if (r.start) proposals.push({ key: 'repo:start', value: { cmd: r.start.cmd, ready_url: r.start.ready_url }, sources: r.start.sources });
  if (r.test) proposals.push({ key: 'repo:test', value: { cmd: r.test.cmd }, sources: r.test.sources });
  if (r.single_test) proposals.push({ key: 'repo:single_test', value: { cmd: r.single_test.cmd, sample_file: r.single_test.sample_file }, sources: r.single_test.sources });

  const rows: FactRow[] = [];
  for (const p of proposals) {
    // Evidence for a command is the repository files that show it; they must exist in the checkout.
    const missing = p.sources.filter((s) => { const n = normalize(s); return n.startsWith('..') || !existsSync(join(dir, n)); });
    if (!p.sources.length || missing.length) {
      summary.rejected.push({ what: p.key, reason: p.sources.length ? `cites files not in the repo: ${missing.join(', ')}` : 'cites no source' });
      continue;
    }
    rows.push(facts.propose({ kind: 'repo_setup', accountRole: null, key: p.key, value: p.value, note: `${p.key.slice(5)}: ${String(p.value.cmd)}`, sourceRunId: res.runId }));
  }
  for (const x of summary.rejected) ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'fact.rejected_by_code', subject: x.what, detail: x });

  // Verify in order: install first (registry egress only), then the rest with no egress.
  const commands = commandsOf(ctx);
  const value = (key: string) => rows.find((f) => f.key === key);
  const runCheck = async (phase: 'setup' | 'check', cmd: string, timeoutMs: number) =>
    commands.run({ phase, image: 'fix', cmd, cwd: dir, timeoutMs, signal: ctx.signal });
  const done = (f: FactRow, ok: boolean, detail: string) => {
    facts.recordVerification(f.id, ok, detail);
    if (ok) { facts.activate(f.id, ctx.actor); summary.activated.push(f.id); } else summary.unverified.push({ key: f.key, detail });
  };
  const install = value('repo:install');
  const installCmd = fix.repo.workdir_setup ?? (install ? (JSON.parse(install.value) as { cmd: string }).cmd : null);
  let installed = !installCmd;
  if (installCmd) {
    const x = await runCheck('setup', installCmd, 20 * 60_000);
    installed = x.exit === 0;
    if (install) done(install, installed, `exit ${x.exit}${x.timedOut ? ' (timed out)' : ''}: ${x.output.slice(-300)}`);
  }
  for (const key of ['repo:test', 'repo:single_test', 'repo:start'] as const) {
    const f = value(key);
    if (!f) continue;
    if (!installed) { done(f, false, 'install did not succeed, so this was not run'); continue; }
    const v = JSON.parse(f.value) as { cmd: string; sample_file?: string; ready_url?: string };
    let cmd = v.cmd;
    if (key === 'repo:single_test') {
      if (!v.cmd.includes('{file}')) { done(f, false, 'the command has no {file}'); continue; }
      if (!v.sample_file || !existsSync(join(dir, normalize(v.sample_file)))) { done(f, false, `sample file ${v.sample_file} is not in the repo`); continue; }
      cmd = singleTestCmd(v.cmd, v.sample_file);
    }
    if (key === 'repo:start') {
      if (!v.ready_url || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(v.ready_url)) { done(f, false, 'ready_url must be a localhost URL'); continue; }
      cmd = startCheck(v.cmd, v.ready_url);
    }
    const x = await runCheck('check', cmd, key === 'repo:test' ? 30 * 60_000 : 10 * 60_000);
    done(f, x.exit === 0, `exit ${x.exit}${x.timedOut ? ' (timed out)' : ''}: ${x.output.slice(-300)}`);
  }
  writeNotes(ctx.db, ctx.config, ctx.baseDir ?? process.cwd(), ctx.secrets ?? [], iso(ctx.clock.now()));
  return summary;
}
