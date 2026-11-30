// scout.refresh (technical design, "Jobs"): clock (weekly, scout.refresh_cron) or queue (guard, on
// auth failures, a failing login recipe or a harness change); dedupe key scout.refresh:<role>. Runs
// the capability probe and the scout for that role, verifies, and activates facts that verify (a
// refreshed fact replaces an active one only if it verifies). The changes are audited for the
// digest. If the login cannot be re-learned, that role's crawlers pause and a person is asked.
import { runProbe } from '../scout/probe.ts';
import { runRepoScout } from '../scout/repo.ts';
import { runScout } from '../scout/run.ts';
import { runAccountScout } from '../accounts/verify.ts';
import { notify } from '../notifier.ts';
import { JobFailure, type JobHandler } from './types.ts';

export const scoutRefreshHandler: JobHandler = {
  kind: 'scout.refresh',
  role: 'scout',
  implemented: true,
  timeoutMs: (ctx) => 3 * (ctx.config.harness.timeout_s.scout ?? 600) * 1000 + 10 * 60_000,
  async handle(job, ctx) {
    if (!ctx.config.scout.enabled) return { outcome: 'nothing_found', summary: 'the scout is disabled (scout.enabled: false)' };
    const role = job.subject ?? (ctx.params.role as string | undefined);
    if (!role) throw new JobFailure('scout.refresh needs an account role (subject)');
    const reason = (ctx.params.reason as string | undefined) ?? 'refresh';
    if (ctx.params.accounts === true) {
      // Account creation only (design addendum 49): the login scout is not rerun and no crawler pauses.
      // A refreshed recipe replaces the active one only if it verifies; a new retire recipe waits for a person.
      const s = await runAccountScout(ctx, role, { reason });
      return { outcome: s.createActive ? 'done' : 'nothing_found',
        summary: `account creation for ${role} (${reason}): ${s.createActive ? 'recipe verified and active' : `not active (${s.createDetail ?? s.outcome})`}${s.retire ? `; retire recipe proposed (${s.retire.passed ? 'replayed cleanly' : 'did not verify'})` : ''}` };
    }
    const probe = await runProbe(ctx, { sandbox: ctx.commands?.kind === 'docker', only: ['harness', 'mcp', 'browser', 'sinks'] });
    if (probe.failed.length) {
      const text = `scout.refresh for ${role}: the capability probe failed: ${probe.failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`;
      await notify(ctx, { level: 'alert', text }, ctx.actor);
      throw new JobFailure(text);
    }
    const s = await runScout(ctx, role, { reason });
    let repo = '';
    if (ctx.config.scout.repo_scout && ctx.config.fix && role === ctx.config.target.accounts[0]?.role) {
      const r = await runRepoScout(ctx, { reason });
      repo = `; repo scout: ${r.activated.length} activated, ${r.unverified.length} unverified`;
    }
    if (!s.loginActive) {
      ctx.controls.pauseAccountRole(role, ctx.actor, `login could not be re-learned (${reason})`);
      await notify(ctx, { level: 'ask', text: `Basset could not re-learn how account role "${role}" signs in (${s.refusal ?? s.outcome}). Its crawlers are paused. Check the login, then run \`basset scout --role ${role}\` and \`basset resume\`.` }, ctx.actor);
    } else {
      ctx.controls.resumeAccountRole(role, ctx.actor);
    }
    return { outcome: s.activated.length ? 'done' : 'nothing_found',
      summary: `role ${role} (${reason}): ${s.proposed} proposed, ${s.activated.length} activated, ${s.unverified.length} unverified, ${s.rejected.length} rejected${s.loginActive ? '' : '; login lost, crawlers paused'}${repo}` };
  },
};
