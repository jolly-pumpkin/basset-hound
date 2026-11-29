// recheck (technical design, "Jobs"; design addenda 5 and 41): once a merged PR's merge SHA is
// deployed (staging, or the PR's preview), replay the ticket's stored repro there. If the bug is
// still present, open a NEW ticket linked to the old one (tickets.regression_of) and send it to a
// person; `merged` stays terminal. sync detects the deployment and enqueues recheck:<pr>.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { dataDir } from '../agent.ts';
import { iso } from '../clock.ts';
import { codeHostFor, repoName } from '../codehost.ts';
import { git } from '../git.ts';
import { runTicketRepro, type ReproOutcome } from '../verify/repro.ts';
import { JobFailure, type CoreContext, type JobContext, type JobHandler } from './types.ts';
import type { PrRow, TicketRow } from '../db/rows.ts';

export interface RecheckOptions {
  /** Replaces the repro run (tests). */
  repro?: (ctx: JobContext, t: TicketRow, baseUrl: string, runId: string) => Promise<ReproOutcome>;
}
let opts: RecheckOptions = {};
export function setRecheckOptions(o: RecheckOptions): void { opts = o; }

/** Reads the deployed SHA from a URL: a JSON body's json_path (dotted), else the body itself. */
export async function readDeployedSha(url: string, jsonPath: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'follow' });
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    try {
      let v: unknown = JSON.parse(text);
      for (const k of jsonPath.split('.').filter(Boolean)) v = (v as Record<string, unknown> | null)?.[k];
      return typeof v === 'string' && v ? v.trim() : null;
    } catch { return /^[0-9a-f]{7,64}$/i.test(text) ? text : null; }
  } catch { return null; }
}

/** Where to read the deployed SHA, and the base URL the repro then runs against: staging, then the PR preview. */
export function deploymentTargets(ctx: CoreContext, pr: PrRow): { where: 'staging' | 'preview'; shaUrl: string; baseUrl: string }[] {
  const u = ctx.config.recheck.deployed_sha_url;
  if (!u) return [];
  const staging = new URL(u, ctx.config.target.base_url);
  const out: { where: 'staging' | 'preview'; shaUrl: string; baseUrl: string }[] = [
    { where: 'staging', shaUrl: staging.href, baseUrl: ctx.config.target.base_url }];
  const tpl = ctx.config.fix?.preview_url_template;
  if (tpl && pr.number !== null) {
    const base = tpl.replace('{number}', String(pr.number));
    out.push({ where: 'preview', shaUrl: new URL(`${staging.pathname}${staging.search}`, base).href, baseUrl: base });
  }
  return out;
}

/** True when `deployed` is the merge commit or descends from it (checked in a cached clone of the repo). */
export async function deployedIncludes(ctx: CoreContext, mergeSha: string, deployed: string): Promise<boolean> {
  if (deployed === mergeSha || (deployed.length >= 7 && mergeSha.startsWith(deployed)) || (mergeSha.length >= 7 && deployed.startsWith(mergeSha))) return true;
  const host = await codeHostFor(ctx);
  const remote = await host.gitRemote(repoName(ctx.config));
  const dir = join(dataDir(ctx.config), 'repo-cache', createHash('sha256').update(remote.url).digest('hex').slice(0, 12));
  if (!existsSync(join(dir, 'HEAD'))) { mkdirSync(dir, { recursive: true }); await git(dir, ['init', '--quiet', '--bare']); }
  await git(dir, ['fetch', '--quiet', remote.url, '+refs/heads/*:refs/remotes/origin/*'], { remote, allowFail: true });
  const r = await git(dir, ['merge-base', '--is-ancestor', mergeSha, deployed], { allowFail: true });
  return r.code === 0;
}

/** sync's part: for merged PRs not rechecked yet, enqueue recheck:<pr> once their merge SHA is deployed. */
export async function enqueueRechecks(ctx: CoreContext, actor: string): Promise<string[]> {
  if (!ctx.config.recheck.deployed_sha_url || !ctx.config.fix) return [];
  const out: string[] = [];
  for (const pr of ctx.db.repos.prs.list({ state: 'merged' }).filter((p) => !p.rechecked_at && p.merge_sha)) {
    for (const t of deploymentTargets(ctx, pr)) {
      const sha = await readDeployedSha(t.shaUrl, ctx.config.recheck.json_path);
      if (!sha || !(await deployedIncludes(ctx, pr.merge_sha!, sha).catch(() => false))) continue;
      const r = ctx.queue.enqueue({ kind: 'recheck', subject: pr.id, dedupeKey: `recheck:${pr.id}`,
        params: { base_url: t.baseUrl, where: t.where, deployed_sha: sha }, createdBy: actor });
      if (r.created) { out.push(pr.id); ctx.db.repos.audit.insert({ actor, action: 'recheck.enqueued', subject: pr.id, detail: { where: t.where, sha } }); }
      break;
    }
  }
  return out;
}

export const recheckHandler: JobHandler = {
  kind: 'recheck',
  implemented: true,
  async handle(job, ctx) {
    const pr = job.subject ? ctx.db.repos.prs.get(job.subject) : undefined;
    if (!pr) throw new JobFailure(`recheck: no PR ${job.subject}`);
    if (pr.state !== 'merged') return { outcome: 'nothing_found', summary: `PR ${pr.id} is ${pr.state}, not merged` };
    if (pr.rechecked_at) return { outcome: 'nothing_found', summary: `PR ${pr.id} was rechecked at ${pr.rechecked_at}` };
    const old = ctx.db.repos.tickets.get(pr.ticket_id)!;
    const p = ctx.params as { base_url?: string; where?: string; deployed_sha?: string };
    const baseUrl = p.base_url ?? ctx.config.target.base_url;
    const runId = ctx.db.repos.runs.start({ jobId: job.id, role: 'recheck', mode: p.where ?? 'staging' });
    const r = await (opts.repro ?? runTicketRepro)(ctx, old, baseUrl, runId);
    ctx.db.repos.runs.finish(runId, { outcome: r.status === 'present' ? 'done' : 'nothing_found' });
    const detail = { pr: pr.id, ticket: old.id, where: p.where ?? 'staging', base_url: baseUrl, deployed_sha: p.deployed_sha ?? null, status: r.status };
    if (r.status === 'error') throw new JobFailure(`recheck: the repro errored on ${baseUrl}: ${r.output.slice(-400)}`);
    ctx.db.repos.prs.update(pr.id, { rechecked_at: iso(ctx.clock.now()) });
    if (r.status !== 'present') {
      ctx.db.repos.audit.insert({ actor: ctx.actor, action: r.status === 'gone' ? 'recheck.passed' : 'recheck.unavailable', subject: old.id, detail: { ...detail, output: r.output.slice(-500) } });
      return { outcome: 'nothing_found', summary: r.status === 'gone' ? `ticket ${old.id}: the bug is gone on ${baseUrl}` : `ticket ${old.id}: ${r.output}` };
    }
    // Still present: a new finding (copied, with the repro output as evidence) and a new linked ticket.
    const f = ctx.db.repos.findings.get(old.primary_finding_id)!;
    const ev = ctx.db.repos.evidence.insert({ runId, kind: 'console', uri: `data:text/plain;base64,${Buffer.from(r.output.slice(-20_000)).toString('base64')}`,
      mime: 'text/plain', caption: `recheck on ${baseUrl}: still present`, sha256: createHash('sha256').update(r.output).digest('hex'), bytes: Buffer.byteLength(r.output) });
    const created = ctx.db.tx(() => {
      const fid = ctx.db.repos.findings.insert({ runId, routeId: f.route_id, surface: f.surface, source: f.source, kind: f.kind, title: f.title,
        expected: f.expected, observed: `Still present after PR #${pr.number ?? '?'} was merged and deployed (${p.where ?? 'staging'}): ${f.observed}`,
        reproSteps: JSON.parse(f.repro_steps) as unknown[], severity: f.severity, modelConfidence: null, fingerprint: f.fingerprint, evidenceIds: [ev] });
      ctx.db.run("UPDATE findings SET confidence_label = 'confirmed', replays_total = 1, replays_present = 1 WHERE id = :id", { id: fid });
      const t = ctx.board.create({ title: `Still present after merge: ${old.title}`, surface: old.surface as 'ui' | 'email' | 'sms', primaryFindingId: fid,
        severity: old.severity, routeId: old.route_id, regressionOf: old.id }, ctx.actor, `recheck: still present after ${pr.url ?? pr.id} merged`);
      ctx.db.repos.findings.link(fid, t.id);
      if (old.repro_script_uri) ctx.db.repos.tickets.setReproScript(t.id, old.repro_script_uri);
      if (f.fingerprint) ctx.db.repos.fingerprints.setTicket(f.fingerprint, t.id);
      ctx.board.transition(t.id, 'needs_human', ctx.actor, `regression of merged ticket ${old.id}: decide whether to reopen the fix`);
      return t;
    });
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'recheck.still_present', subject: old.id, detail: { ...detail, new_ticket: created.id } });
    return { outcome: 'done', summary: `ticket ${old.id}: still present on ${baseUrl}; opened ${created.id} (needs_human), linked to it` };
  },
};
