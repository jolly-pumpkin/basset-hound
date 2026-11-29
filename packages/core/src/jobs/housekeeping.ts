// housekeeping (technical design, "Jobs"): purge evidence past limits.evidence_retention_days,
// `VACUUM INTO` a dated backup beside basset.db, and keep the 7 newest backups.
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EvidenceStore } from '@basset/plugin-api';
import { pluginsFor } from '../browser.ts';
import { iso } from '../clock.ts';
import { localDay } from '../metrics.ts';
import type { CoreContext, JobHandler } from './types.ts';

export const BACKUPS_KEPT = 7;

export function backupDir(ctx: CoreContext): string { return join(dirname(ctx.db.path), 'backups'); }

/** VACUUM INTO backups/basset-YYYY-MM-DD.db (today's is replaced), then keeps the newest 7. */
export function backup(ctx: CoreContext, now = ctx.clock.now()): { path: string; removed: string[] } {
  const dir = backupDir(ctx);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `basset-${localDay(now, ctx.config.schedule.tz)}.db`);
  if (existsSync(path)) rmSync(path);
  ctx.db.sql.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  const all = readdirSync(dir).filter((f) => /^basset-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  const removed = all.slice(0, Math.max(0, all.length - BACKUPS_KEPT));
  for (const f of removed) rmSync(join(dir, f));
  return { path, removed };
}

export async function purgeEvidence(ctx: CoreContext, now = ctx.clock.now()): Promise<{ cutoff: string; files: number; rows: number }> {
  const cutoff = new Date(now.getTime() - ctx.config.limits.evidence_retention_days * 24 * 3600_000);
  const store = await (await pluginsFor(ctx)).create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options) as EvidenceStore;
  const files = await store.purgeOlderThan(cutoff);
  const rows = ctx.db.run('DELETE FROM evidence WHERE created_at < :c', { c: iso(cutoff) }).changes;
  return { cutoff: iso(cutoff), files, rows };
}

export const housekeepingHandler: JobHandler = {
  kind: 'housekeeping',
  implemented: true,
  async handle(_job, ctx) {
    const p = await purgeEvidence(ctx);
    const b = backup(ctx);
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'housekeeping', detail: { ...p, backup: b.path, removed: b.removed } });
    return { outcome: 'done', summary: `purged ${p.files} evidence file(s) and ${p.rows} row(s) older than ${p.cutoff}; backup ${b.path}; removed ${b.removed.length} old backup(s)` };
  },
};
