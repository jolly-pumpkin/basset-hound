// When guard enqueues scout.refresh for an account role (technical design, "Refresh"):
//  - in 24 hours, scout.refresh_after_auth_failures or more runs working as that role ended with
//    AUTH_WALL or SESSION_LOST;
//  - the login recipe failed on replay (auth-recipe; audited as auth.recipe_failed);
//  - basset doctor saw a harness version change (settings scout.refresh_wanted).
// Only events after the role's last refresh count, so one failure burst queues one refresh.
import { accountRoleOf } from '../agent.ts';
import { iso } from '../clock.ts';
import type { JobRow } from '../db/index.ts';
import type { CoreContext } from '../jobs/types.ts';

export const REFRESH_WANTED = 'scout.refresh_wanted';
export const lastRefreshKey = (role: string) => `scout.refresh_last:${role}`;
const AUTH_CODES = ['AUTH_WALL', 'SESSION_LOST'];

export interface RefreshTrigger { role: string; reason: string }

export function scoutRefreshTriggers(ctx: CoreContext, now = ctx.clock.now()): RefreshTrigger[] {
  if (!ctx.config.scout.enabled) return [];
  const since24 = iso(new Date(now.getTime() - 24 * 3600_000));
  const roles = [...new Set(ctx.config.target.accounts.map((a) => a.role))];
  const out: RefreshTrigger[] = [];
  const wanted = ctx.db.repos.settings.get<{ reason: string; at: string }>(REFRESH_WANTED);
  for (const role of roles) {
    const after = [since24, ctx.db.repos.settings.get<string>(lastRefreshKey(role)) ?? ''].sort().at(-1)!;
    const runs = ctx.db.all<{ refusal_code: string; job_id: string }>(
      `SELECT r.refusal_code, r.job_id FROM runs r WHERE r.started_at > :after AND r.refusal_code IN (${AUTH_CODES.map((c) => `'${c}'`).join(',')})`, { after });
    const n = runs.filter((r) => {
      const job = ctx.db.repos.jobs.get(r.job_id) as JobRow | undefined;
      return job && accountRoleOf(ctx.config, job) === role;
    }).length;
    if (n >= ctx.config.scout.refresh_after_auth_failures) { out.push({ role, reason: `${n} runs ended AUTH_WALL or SESSION_LOST in 24 h` }); continue; }
    const failed = ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.recipe_failed' AND subject = :role AND at > :after`, { role, after });
    if (failed?.n) { out.push({ role, reason: 'the login recipe failed on replay' }); continue; }
    if (wanted && wanted.at > after) out.push({ role, reason: wanted.reason });
  }
  return out;
}

/** Enqueues scout.refresh:<role> for each trigger. Returns the roles enqueued. */
export function enqueueScoutRefresh(ctx: CoreContext, actor = 'scheduler'): string[] {
  const done: string[] = [];
  for (const t of scoutRefreshTriggers(ctx)) {
    const r = ctx.queue.enqueue({ kind: 'scout.refresh', subject: t.role, dedupeKey: `scout.refresh:${t.role}`, params: { reason: t.reason }, createdBy: actor });
    ctx.db.repos.settings.set(lastRefreshKey(t.role), iso(ctx.clock.now()));
    if (r.created) {
      ctx.db.repos.audit.insert({ actor, action: 'guard.scout_refresh', subject: t.role, detail: { reason: t.reason } });
      done.push(t.role);
    }
  }
  if (done.length || ctx.db.repos.settings.get(REFRESH_WANTED)) ctx.db.repos.settings.delete(REFRESH_WANTED);
  return done;
}
