// Clock jobs: each cron slot is enqueued once with dedupe key kind:<slot>. The last fired
// slot per kind is stored in settings, so a daemon restart cannot fire the same slot twice.
import { Cron } from 'croner';
import { iso } from './clock.ts';
import { CLOCK_KINDS } from './config/schema.ts';
import { KEYS } from './control.ts';
import type { JobRegistry } from './jobs/registry.ts';
import type { CoreContext } from './jobs/types.ts';

export interface ClockFire { kind: string; slot: string; created: boolean }

export function cronFor(ctx: CoreContext, kind: string): Cron | null {
  const expr = (ctx.config.schedule as Record<string, unknown>)[kind];
  if (typeof expr !== 'string' || !expr) return null;
  return new Cron(expr, { timezone: ctx.config.schedule.tz, paused: true });
}

/** Most recent slot of `cron` in (after, now], or null. */
export function latestSlot(cron: Cron, after: Date, now: Date): Date | null {
  let latest: Date | null = null;
  let cursor: Date | null = cron.nextRun(after);
  // Bounded walk: every-minute crons over a long gap stay cheap enough, but cap anyway.
  for (let i = 0; cursor && cursor <= now && i < 100_000; i++) {
    latest = cursor;
    cursor = cron.nextRun(cursor);
  }
  return latest;
}

/**
 * Enqueues due clock jobs. A slot missed while nothing was running (daemon down, no tick)
 * is coalesced: only the most recent missed slot per kind fires. Kinds that are not
 * implemented yet are not scheduled.
 */
export function enqueueDueClockJobs(ctx: CoreContext, registry: JobRegistry, now: Date = ctx.clock.now()): ClockFire[] {
  const fired: ClockFire[] = [];
  const implemented = new Set(registry.implementedKinds());
  for (const kind of CLOCK_KINDS) {
    if (!implemented.has(kind)) continue;
    const cron = cronFor(ctx, kind);
    if (!cron) continue;
    const key = KEYS.lastSlot(kind);
    const last = ctx.db.repos.settings.get<string>(key);
    if (!last) {
      // First sight of this kind: start counting from now, so a fresh install does not
      // fire a backlog.
      ctx.db.repos.settings.set(key, iso(now));
      continue;
    }
    const slot = latestSlot(cron, new Date(last), now);
    if (!slot) continue;
    const slotIso = iso(slot);
    if (kind === 'crawl.ui') {
      // One job per surface: crawl.ui:<surface>:<slot> (surfaces with runs_per_day 0 are off).
      for (const surface of ctx.config.crawl.surfaces.filter((x) => x.runs_per_day > 0)) {
        const res = ctx.queue.enqueue({ kind, subject: surface.id, dedupeKey: `${kind}:${surface.id}:${slotIso}`,
          params: { slot: slotIso }, createdBy: 'scheduler' });
        fired.push({ kind, slot: slotIso, created: res.created });
      }
    } else {
      const res = ctx.queue.enqueue({ kind, dedupeKey: `${kind}:${slotIso}`, params: { slot: slotIso },
        createdBy: 'scheduler' });
      fired.push({ kind, slot: slotIso, created: res.created });
    }
    ctx.db.repos.settings.set(key, slotIso);
  }
  return fired;
}

/** Queue work detection: handlers that enqueue from board state land with their milestones. */
export function enqueueQueueWork(_ctx: CoreContext, _registry: JobRegistry): number {
  return 0;
}
