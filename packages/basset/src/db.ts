// basset.db: three tables. Agents and humans change findings only through this module (via the CLI).
import { Database } from 'bun:sqlite';
import { fingerprint, normalizeText } from './fingerprint.ts';

export const STATUSES = ['new', 'confirmed', 'approved', 'fixing', 'pr_open', 'duplicate', 'rejected', 'refused'] as const;
export type Status = typeof STATUSES[number];

/** Allowed moves. Anything else needs --force (humans only). */
const NEXT: Record<Status, Status[]> = {
  new: ['confirmed', 'duplicate', 'rejected'],
  confirmed: ['approved', 'rejected', 'duplicate'],
  approved: ['fixing', 'rejected'],
  fixing: ['pr_open', 'refused', 'approved'],
  pr_open: [],
  duplicate: ['new'],
  rejected: ['new'],
  refused: ['approved', 'rejected'],
};

/** What each agent role may set. A human (no BASSET_ROLE) may make any move in NEXT. */
const ROLE_MAY: Record<string, Status[]> = { hunter: [], verifier: ['confirmed', 'duplicate', 'rejected'], fixer: ['refused'] };
const NEEDS_REASON: Status[] = ['duplicate', 'rejected', 'refused'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  title TEXT NOT NULL,
  severity TEXT NOT NULL,
  category TEXT NOT NULL,
  mode TEXT,
  url TEXT NOT NULL,
  steps TEXT NOT NULL,          -- JSON array of strings
  expected TEXT,
  actual TEXT NOT NULL,
  evidence TEXT NOT NULL,       -- JSON array of paths
  run_id TEXT,
  duplicate_of INTEGER REFERENCES findings(id),
  pr_url TEXT,
  reason TEXT,                  -- the reason given with the latest status change
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_status ON findings(status, id);
CREATE INDEX IF NOT EXISTS findings_fp ON findings(fingerprint);
CREATE TABLE IF NOT EXISTS verdicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL REFERENCES findings(id),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  actor TEXT NOT NULL,          -- hunter | verifier | fixer | runner | human
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  harness TEXT,
  model TEXT,
  status TEXT NOT NULL,         -- running | ok | refused | blocked | error | skipped
  summary TEXT,
  finding_ids TEXT NOT NULL DEFAULT '[]',
  exit_code INTEGER,
  log_path TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_role ON runs(role, started_at);
`;

export interface Finding {
  id: number; fingerprint: string; status: Status; title: string; severity: string; category: string; mode: string | null;
  url: string; steps: string[]; expected: string | null; actual: string; evidence: string[]; run_id: string | null;
  duplicate_of: number | null; pr_url: string | null; reason: string | null; created_at: string; updated_at: string;
}
export interface Verdict { id: number; finding_id: number; from_status: Status; to_status: Status; actor: string; reason: string | null; created_at: string }
export interface Run {
  id: string; role: string; harness: string | null; model: string | null; status: string; summary: string | null;
  finding_ids: string; exit_code: number | null; log_path: string | null; started_at: string; finished_at: string | null;
}

export interface NewFinding {
  title: string; severity: string; category: string; mode?: string; url: string; steps: string[];
  expected?: string; actual: string; evidence?: string[];
  /** A stable signature for dedupe: console message, "METHOD /path status", selector, or "template check". Defaults to the title. */
  signature?: string;
}

const now = () => new Date().toISOString();
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

/** Path of the URL with ids and numbers replaced, so /orders/123 and /orders/456 match. */
export function routeTemplate(url: string): string {
  let path = url;
  try { path = new URL(url, 'http://x').pathname; } catch { /* keep as is */ }
  return path.split('/').map(normalizeText).join('/');
}

export function findingFingerprint(f: NewFinding): string {
  return fingerprint({
    surface: f.mode === 'notifications' ? 'notification' : 'ui', routeTemplate: routeTemplate(f.url),
    kind: f.category.toLowerCase(), signatureType: 'message', signature: f.signature ?? f.title,
  });
}

function hydrate(r: Record<string, unknown> | null): Finding | null {
  if (!r) return null;
  return { ...r, steps: JSON.parse(r.steps as string), evidence: JSON.parse(r.evidence as string) } as Finding;
}

export class Store {
  readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }
  close(): void { this.db.close(); }

  /** Inserts a finding as `new`, or returns the existing id when the fingerprint matches exactly. */
  add(input: NewFinding, runId: string | null = null): { id: number; duplicate: boolean } {
    for (const k of ['title', 'severity', 'category', 'url', 'actual'] as const) {
      if (typeof input[k] !== 'string' || !input[k].trim()) throw new Error(`finding needs a non-empty "${k}"`);
    }
    if (!Array.isArray(input.steps) || !input.steps.length) throw new Error('finding needs "steps": a non-empty array of strings');
    const severity = input.severity.toLowerCase();
    if (!SEVERITIES.includes(severity)) throw new Error(`severity must be one of ${SEVERITIES.join(', ')}`);
    const fp = findingFingerprint(input);
    const existing = this.db.query<{ id: number }, [string]>('SELECT id FROM findings WHERE fingerprint = ? ORDER BY id LIMIT 1').get(fp);
    if (existing) return { id: existing.id, duplicate: true };
    const t = now();
    const row = this.db.query<{ id: number }, Record<string, string | null>>(
      `INSERT INTO findings (fingerprint, title, severity, category, mode, url, steps, expected, actual, evidence, run_id, created_at, updated_at)
       VALUES ($fp, $title, $severity, $category, $mode, $url, $steps, $expected, $actual, $evidence, $run, $t, $t) RETURNING id`).get({
      $fp: fp, $title: input.title.trim(), $severity: severity, $category: input.category.toLowerCase(), $mode: input.mode ?? null,
      $url: input.url, $steps: JSON.stringify(input.steps.map(String)), $expected: input.expected ?? null, $actual: input.actual,
      $evidence: JSON.stringify(input.evidence ?? []), $run: runId, $t: t,
    });
    return { id: row!.id, duplicate: false };
  }

  get(id: number): Finding | null {
    return hydrate(this.db.query<Record<string, unknown>, [number]>('SELECT * FROM findings WHERE id = ?').get(id));
  }

  list(opts: { status?: Status; limit?: number; order?: 'asc' | 'desc' } = {}): Finding[] {
    const where = opts.status ? 'WHERE status = $status' : '';
    const rows = this.db.query<Record<string, unknown>, Record<string, string | number>>(
      `SELECT * FROM findings ${where} ORDER BY id ${opts.order === 'desc' ? 'DESC' : 'ASC'} LIMIT $limit`)
      .all({ ...(opts.status ? { $status: opts.status } : {}), $limit: opts.limit ?? 1000 });
    return rows.map((r) => hydrate(r)!);
  }

  verdicts(findingId: number): Verdict[] {
    return this.db.query<Verdict, [number]>('SELECT * FROM verdicts WHERE finding_id = ? ORDER BY id').all(findingId);
  }

  setStatus(id: number, to: Status, opts: { actor: string; reason?: string | null; duplicateOf?: number; prUrl?: string; force?: boolean }): Finding {
    if (!STATUSES.includes(to)) throw new Error(`unknown status "${to}"; one of ${STATUSES.join(', ')}`);
    return this.db.transaction(() => {
      const f = this.get(id);
      if (!f) throw new Error(`no finding ${id}`);
      const roleMay = ROLE_MAY[opts.actor];
      if (roleMay && !roleMay.includes(to)) throw new Error(`the ${opts.actor} may not set "${to}" (allowed: ${roleMay.join(', ') || 'none'})`);
      if (opts.force && opts.actor !== 'human') throw new Error('only a human may use --force');
      if (!opts.force && !NEXT[f.status].includes(to)) throw new Error(`cannot move finding ${id} from "${f.status}" to "${to}"`);
      if (NEEDS_REASON.includes(to) && !opts.reason?.trim()) throw new Error(`"${to}" needs a reason`);
      if (to === 'duplicate') {
        if (!opts.duplicateOf || opts.duplicateOf === id || !this.get(opts.duplicateOf)) throw new Error('"duplicate" needs --of <id> naming another finding');
      }
      this.db.query(`UPDATE findings SET status = $to, reason = $reason, duplicate_of = $dup, pr_url = COALESCE($pr, pr_url), updated_at = $t WHERE id = $id`)
        .run({ $to: to, $reason: opts.reason ?? null, $dup: to === 'duplicate' ? opts.duplicateOf! : f.duplicate_of, $pr: opts.prUrl ?? null, $t: now(), $id: id });
      this.db.query('INSERT INTO verdicts (finding_id, from_status, to_status, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, f.status, to, opts.actor, opts.reason ?? null, now());
      return this.get(id)!;
    })();
  }

  startRun(r: { id: string; role: string; harness?: string; model?: string }): void {
    this.db.query(`INSERT INTO runs (id, role, harness, model, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)`)
      .run(r.id, r.role, r.harness ?? null, r.model ?? null, now());
  }

  finishRun(id: string, r: { status: string; summary?: string | null; findingIds?: number[]; exitCode?: number | null; logPath?: string | null }): void {
    this.db.query(`UPDATE runs SET status = ?, summary = ?, finding_ids = ?, exit_code = ?, log_path = ?, finished_at = ? WHERE id = ?`)
      .run(r.status, r.summary ?? null, JSON.stringify(r.findingIds ?? []), r.exitCode ?? null, r.logPath ?? null, now(), id);
  }

  /** Runs of a role started since midnight local time, skipped runs excluded (for the daily cap). */
  runsToday(role: string): number {
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    return this.db.query<{ n: number }, [string, string]>(`SELECT COUNT(*) AS n FROM runs WHERE role = ? AND started_at >= ? AND status != 'skipped'`)
      .get(role, midnight.toISOString())!.n;
  }

  runs(limit = 20): Run[] {
    return this.db.query<Run, [number]>('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit);
  }
}
