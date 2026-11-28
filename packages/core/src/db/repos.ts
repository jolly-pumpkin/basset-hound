// Typed repositories. Ticket state is deliberately absent here: only core/board changes it.
import { iso } from '../clock.ts';
import { ulid } from '../ids.ts';
import type { Db } from './index.ts';
import type {
  AuditRow, DenylistRow, EvidenceRow, FindingRow, JobRow, PrRow, RouteRow, RouteSource, RouteStatus, RunRow,
  TicketEventRow, TicketRow, VerdictRow,
} from './rows.ts';

export interface Repos {
  audit: {
    /** audit_log is append-only: insert is the only write the db layer exposes. */
    insert(e: { actor: string; action: string; subject?: string | null; detail?: unknown }): void;
    list(opts?: { subject?: string; limit?: number }): AuditRow[];
  };
  settings: {
    get<T = unknown>(key: string): T | null;
    set(key: string, value: unknown): void;
    delete(key: string): void;
  };
  jobs: {
    get(id: string): JobRow | undefined;
    list(opts?: { state?: string; kind?: string; limit?: number }): JobRow[];
  };
  runs: {
    get(id: string): RunRow | undefined;
    byJob(jobId: string): RunRow[];
    start(r: { jobId: string; role: string; harness?: string | null; model?: string | null; mode?: string | null;
      promptHash?: string | null }): string;
    finish(id: string, r: Partial<Pick<RunRow, 'outcome' | 'refusal_code' | 'input_tokens' | 'output_tokens'
      | 'cost_usd' | 'wall_ms' | 'transcript_uri' | 'result_json'>>): void;
  };
  tickets: {
    get(id: string): TicketRow | undefined;
    list(opts?: { state?: string; limit?: number }): TicketRow[];
    events(id: string): TicketEventRow[];
    verdicts(id: string): VerdictRow[];
  };
  prs: {
    get(id: string): PrRow | undefined;
    list(opts?: { state?: string }): PrRow[];
  };
  evidence: {
    byRun(runId: string): EvidenceRow[];
    get(id: string): EvidenceRow | undefined;
    insert(e: { id?: string; runId: string; kind: string; uri: string; mime: string; caption?: string | null;
      sha256: string; bytes: number }): string;
  };
  routes: {
    get(id: string): RouteRow | undefined;
    byTemplate(template: string): RouteRow | undefined;
    list(opts?: { status?: string }): RouteRow[];
    /**
     * Inserts a route or merges into the existing row: roles and tasks are unioned, and a higher
     * status is kept (excluded > pinned > active > discovered > gone; a reviewed route keeps its own).
     */
    upsert(r: { template: string; title?: string | null; source: RouteSource; status?: RouteStatus; roles?: string[];
      tasks?: string[]; weight?: number }): { route: RouteRow; created: boolean };
    visited(id: string, at?: string): void;
    review(id: string, patch: { status?: RouteStatus; tasks?: string[]; title?: string | null }): void;
  };
  denylist: {
    list(opts?: { status?: string; kind?: string }): DenylistRow[];
    /** Adds an entry if (kind, pattern) is new; existing entries keep their status. */
    propose(e: { kind: DenylistRow['kind']; pattern: string; source: string; status?: DenylistRow['status'] }): { row: DenylistRow; created: boolean };
    setStatus(id: string, status: DenylistRow['status']): void;
  };
  findings: {
    get(id: string): FindingRow | undefined;
    byRun(runId: string): FindingRow[];
    insert(f: { runId: string; routeId: string | null; surface: FindingRow['surface']; source: FindingRow['source']; kind: string;
      title: string; expected: string | null; observed: string; reproSteps: unknown[]; severity: string | null;
      modelConfidence: number | null; fingerprint: string | null; evidenceIds: string[] }): string;
  };
  promptVersions: {
    /** Records a rendered template's hash once (sha256 of the template without job inputs). */
    upsert(p: { hash: string; role: string; templatePath: string }): void;
    get(hash: string): { hash: string; role: string; template_path: string; created_at: string } | undefined;
  };
}

export function createRepos(db: Db): Repos {
  return {
    audit: {
      insert(e) {
        db.run('INSERT INTO audit_log (at, actor, action, subject, detail) VALUES (:at, :actor, :action, :subject, :detail)', {
          at: iso(), actor: e.actor, action: e.action, subject: e.subject ?? null,
          detail: e.detail === undefined ? null : typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail),
        });
      },
      list(opts = {}) {
        return db.all<AuditRow>(
          `SELECT * FROM audit_log ${opts.subject ? 'WHERE subject = :subject' : ''} ORDER BY id DESC LIMIT :limit`,
          { subject: opts.subject, limit: opts.limit ?? 100 });
      },
    },
    settings: {
      get<T>(key: string) {
        const row = db.get<{ value: string }>('SELECT value FROM settings WHERE key = :key', { key });
        return row ? (JSON.parse(row.value) as T) : null;
      },
      set(key, value) {
        db.run(`INSERT INTO settings (key, value, updated_at) VALUES (:key, :value, :at)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        { key, value: JSON.stringify(value), at: iso() });
      },
      delete(key) { db.run('DELETE FROM settings WHERE key = :key', { key }); },
    },
    jobs: {
      get: (id) => db.get<JobRow>('SELECT * FROM jobs WHERE id = :id', { id }),
      list(opts = {}) {
        const where: string[] = [];
        if (opts.state) where.push('state = :state');
        if (opts.kind) where.push('kind = :kind');
        return db.all<JobRow>(
          `SELECT * FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT :limit`,
          { state: opts.state, kind: opts.kind, limit: opts.limit ?? 100 });
      },
    },
    runs: {
      get: (id) => db.get<RunRow>('SELECT * FROM runs WHERE id = :id', { id }),
      byJob: (jobId) => db.all<RunRow>('SELECT * FROM runs WHERE job_id = :jobId ORDER BY started_at', { jobId }),
      start(r) {
        const id = ulid();
        db.run(`INSERT INTO runs (id, job_id, role, harness, model, mode, prompt_hash, started_at)
          VALUES (:id, :job, :role, :harness, :model, :mode, :hash, :at)`, {
          id, job: r.jobId, role: r.role, harness: r.harness ?? null, model: r.model ?? null,
          mode: r.mode ?? null, hash: r.promptHash ?? null, at: iso(),
        });
        return id;
      },
      finish(id, r) {
        db.run(`UPDATE runs SET ended_at = :at, outcome = :outcome, refusal_code = :refusal,
          input_tokens = :inTok, output_tokens = :outTok, cost_usd = :cost, wall_ms = :wall,
          transcript_uri = :transcript, result_json = :result WHERE id = :id`, {
          id, at: iso(), outcome: r.outcome ?? null, refusal: r.refusal_code ?? null,
          inTok: r.input_tokens ?? null, outTok: r.output_tokens ?? null, cost: r.cost_usd ?? null,
          wall: r.wall_ms ?? null, transcript: r.transcript_uri ?? null, result: r.result_json ?? null,
        });
      },
    },
    tickets: {
      get: (id) => db.get<TicketRow>('SELECT * FROM tickets WHERE id = :id', { id }),
      list(opts = {}) {
        return db.all<TicketRow>(
          `SELECT * FROM tickets ${opts.state ? 'WHERE state = :state' : ''} ORDER BY created_at, id LIMIT :limit`,
          { state: opts.state, limit: opts.limit ?? 500 });
      },
      events: (id) => db.all<TicketEventRow>(
        'SELECT * FROM ticket_events WHERE ticket_id = :id ORDER BY created_at, id', { id }),
      verdicts: (id) => db.all<VerdictRow>(
        'SELECT * FROM verdicts WHERE ticket_id = :id ORDER BY created_at, id', { id }),
    },
    prs: {
      get: (id) => db.get<PrRow>('SELECT * FROM prs WHERE id = :id', { id }),
      list: (opts = {}) => db.all<PrRow>(
        `SELECT * FROM prs ${opts.state ? 'WHERE state = :state' : ''} ORDER BY created_at`, { state: opts.state }),
    },
    evidence: {
      byRun: (runId) => db.all<EvidenceRow>('SELECT * FROM evidence WHERE run_id = :runId ORDER BY created_at', { runId }),
      get: (id) => db.get<EvidenceRow>('SELECT * FROM evidence WHERE id = :id', { id }),
      insert(e) {
        const id = e.id ?? ulid();
        db.run(`INSERT INTO evidence (id, run_id, kind, uri, mime, caption, sha256, bytes, created_at)
          VALUES (:id, :run, :kind, :uri, :mime, :caption, :sha, :bytes, :at)`, {
          id, run: e.runId, kind: e.kind, uri: e.uri, mime: e.mime, caption: e.caption ?? null,
          sha: e.sha256, bytes: e.bytes, at: iso(),
        });
        return id;
      },
    },
    routes: {
      get: (id) => db.get<RouteRow>('SELECT * FROM routes WHERE id = :id', { id }),
      byTemplate: (template) => db.get<RouteRow>('SELECT * FROM routes WHERE path_template = :t', { t: template }),
      list: (opts = {}) => db.all<RouteRow>(
        `SELECT * FROM routes ${opts.status ? 'WHERE status = :status' : ''} ORDER BY path_template`, { status: opts.status }),
      upsert(r) {
        const rank: Record<string, number> = { excluded: 5, pinned: 4, active: 3, discovered: 2, gone: 1 };
        const prev = db.get<RouteRow>('SELECT * FROM routes WHERE path_template = :t', { t: r.template });
        const status = r.status ?? (r.source === 'pinned' ? 'pinned' : 'discovered');
        if (!prev) {
          const id = ulid();
          db.run(`INSERT INTO routes (id, path_template, title, source, status, roles, tasks, weight, created_at)
            VALUES (:id, :t, :title, :source, :status, :roles, :tasks, :weight, :at)`, {
            id, t: r.template, title: r.title ?? null, source: r.source, status, roles: JSON.stringify([...new Set(r.roles ?? [])]),
            tasks: JSON.stringify([...new Set(r.tasks ?? [])]), weight: r.weight ?? 1.0, at: iso(),
          });
          return { route: db.get<RouteRow>('SELECT * FROM routes WHERE id = :id', { id })!, created: true };
        }
        const roles = [...new Set([...(JSON.parse(prev.roles) as string[]), ...(r.roles ?? [])])];
        const tasks = [...new Set([...(JSON.parse(prev.tasks) as string[]), ...(r.tasks ?? [])])];
        const keep = Boolean(prev.reviewed_at) || (rank[prev.status] ?? 0) >= (rank[status] ?? 0);
        db.run(`UPDATE routes SET title = COALESCE(title, :title), roles = :roles, tasks = :tasks, status = :status,
          source = :source WHERE id = :id`, {
          id: prev.id, title: r.title ?? null, roles: JSON.stringify(roles), tasks: JSON.stringify(tasks),
          status: keep ? prev.status : status, source: keep ? prev.source : r.source,
        });
        return { route: db.get<RouteRow>('SELECT * FROM routes WHERE id = :id', { id: prev.id })!, created: false };
      },
      visited(id, at = iso()) { db.run('UPDATE routes SET last_visited_at = :at WHERE id = :id', { id, at }); },
      review(id, patch) {
        db.run(`UPDATE routes SET status = COALESCE(:status, status), tasks = COALESCE(:tasks, tasks),
          title = COALESCE(:title, title), reviewed_at = :at WHERE id = :id`, {
          id, status: patch.status ?? null, tasks: patch.tasks ? JSON.stringify(patch.tasks) : null, title: patch.title ?? null, at: iso(),
        });
      },
    },
    denylist: {
      list(opts = {}) {
        const where: string[] = [];
        if (opts.status) where.push('status = :status');
        if (opts.kind) where.push('kind = :kind');
        return db.all<DenylistRow>(`SELECT * FROM denylist ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at, id`,
          { status: opts.status, kind: opts.kind });
      },
      propose(e) {
        const prev = db.get<DenylistRow>('SELECT * FROM denylist WHERE kind = :k AND pattern = :p', { k: e.kind, p: e.pattern });
        if (prev) return { row: prev, created: false };
        const id = ulid();
        db.run(`INSERT INTO denylist (id, kind, pattern, status, source, created_at) VALUES (:id, :k, :p, :s, :src, :at)`,
          { id, k: e.kind, p: e.pattern, s: e.status ?? 'proposed', src: e.source, at: iso() });
        return { row: db.get<DenylistRow>('SELECT * FROM denylist WHERE id = :id', { id })!, created: true };
      },
      setStatus(id, status) { db.run('UPDATE denylist SET status = :s WHERE id = :id', { id, s: status }); },
    },
    findings: {
      get: (id) => db.get<FindingRow>('SELECT * FROM findings WHERE id = :id', { id }),
      byRun: (runId) => db.all<FindingRow>('SELECT * FROM findings WHERE run_id = :runId ORDER BY created_at, id', { runId }),
      insert(f) {
        if (!f.evidenceIds.length) throw new Error('a finding must cite at least one evidence id');
        const id = ulid();
        db.run(`INSERT INTO findings (id, run_id, route_id, surface, source, kind, title, expected, observed, repro_steps,
          severity, model_confidence, fingerprint, evidence_ids, created_at)
          VALUES (:id, :run, :route, :surface, :source, :kind, :title, :expected, :observed, :steps, :severity, :conf, :fp, :ev, :at)`, {
          id, run: f.runId, route: f.routeId, surface: f.surface, source: f.source, kind: f.kind, title: f.title,
          expected: f.expected, observed: f.observed, steps: JSON.stringify(f.reproSteps), severity: f.severity,
          conf: f.modelConfidence, fp: f.fingerprint, ev: JSON.stringify(f.evidenceIds), at: iso(),
        });
        return id;
      },
    },
    promptVersions: {
      upsert(p) {
        db.run(`INSERT INTO prompt_versions (hash, role, template_path, created_at) VALUES (:hash, :role, :path, :at)
          ON CONFLICT(hash) DO NOTHING`, { hash: p.hash, role: p.role, path: p.templatePath, at: iso() });
      },
      get: (hash) => db.get('SELECT * FROM prompt_versions WHERE hash = :hash', { hash }),
    },
  };
}
