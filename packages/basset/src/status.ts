// `basset status`: is the scheduler up, what each role is doing and did last, and where the findings stand.
import { join } from 'node:path';
import { Cron } from 'croner';
import { ROLES, type Config } from './config.ts';
import type { Run, Store } from './db.ts';
import { livePid, schedulerPid } from './scheduler.ts';

export interface RoleStatus {
  role: string; schedule: string; next: string | null; running_pid: number | null;
  runs_today: number; daily_cap: number; last: Pick<Run, 'id' | 'status' | 'summary' | 'started_at'> | null;
}
export interface Status {
  scheduler_pid: number | null; roles: RoleStatus[]; findings: Record<string, number>; awaiting_review: number;
  /** Of the confirmed findings a human decided, the share approved. */
  precision: number | null;
  duplicate_rate: number | null;
}

export function status(cfg: Config, store: Store): Status {
  const q = <T>(sql: string, ...args: string[]) => store.db.query<T, string[]>(sql).all(...args);
  const findings = Object.fromEntries(q<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM findings GROUP BY status').map((r) => [r.status, r.n]));
  const total = Object.values(findings).reduce((a, b) => a + b, 0);
  const human = Object.fromEntries(q<{ to_status: string; n: number }>(
    `SELECT to_status, COUNT(DISTINCT finding_id) AS n FROM verdicts WHERE actor = 'human' AND from_status = 'confirmed' GROUP BY to_status`)
    .map((r) => [r.to_status, r.n]));
  const decided = (human.approved ?? 0) + (human.rejected ?? 0);
  const roles = ROLES.filter((r) => cfg.roles[r].harness).map((role): RoleStatus => {
    const rc = cfg.roles[role];
    const last = q<Run>(`SELECT * FROM runs WHERE role = ? AND status != 'running' ORDER BY started_at DESC LIMIT 1`, role)[0];
    return {
      role, schedule: rc.schedule, next: new Cron(rc.schedule, { paused: true }).nextRun()?.toISOString() ?? null,
      running_pid: livePid(join(cfg.state_dir, 'locks', `${role}.lock`)), runs_today: store.runsToday(role), daily_cap: rc.daily_cap,
      last: last ? { id: last.id, status: last.status, summary: last.summary, started_at: last.started_at } : null,
    };
  });
  return {
    scheduler_pid: schedulerPid(cfg), roles, findings, awaiting_review: findings.confirmed ?? 0,
    precision: decided ? (human.approved ?? 0) / decided : null, duplicate_rate: total ? (findings.duplicate ?? 0) / total : null,
  };
}

const pct = (x: number | null) => (x === null ? '-' : `${Math.round(x * 100)}%`);
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');

export function formatStatus(s: Status): string {
  const lines = [s.scheduler_pid ? `scheduler: running (pid ${s.scheduler_pid})` : 'scheduler: stopped (basset start, or runs from cron)'];
  for (const r of s.roles) {
    const now = r.running_pid ? 'RUNNING now' : `next ${s.scheduler_pid ? time(r.next) : '-'}`;
    const last = r.last ? `last ${r.last.status} ${time(r.last.started_at)}: ${(r.last.summary ?? '').slice(0, 90)}` : 'never run';
    lines.push(`  ${r.role.padEnd(9)} ${now.padEnd(22)} ${`${r.runs_today}/${r.daily_cap} today`.padEnd(12)} ${last}`);
  }
  const order = ['new', 'confirmed', 'approved', 'fixing', 'pr_open', 'duplicate', 'rejected', 'refused'];
  lines.push(`findings: ${order.filter((k) => s.findings[k]).map((k) => `${k} ${s.findings[k]}`).join(', ') || 'none'}`);
  if (s.awaiting_review) lines.push(`  ${s.awaiting_review} awaiting your review: basset review`);
  lines.push(`precision ${pct(s.precision)}, duplicate rate ${pct(s.duplicate_rate)}`);
  return lines.join('\n');
}
