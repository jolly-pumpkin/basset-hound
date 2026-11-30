// Typed repositories. Ticket state is deliberately absent here: only core/board changes it.
import { iso } from '../clock.ts';
import { ulid } from '../ids.ts';
import type { Db } from './index.ts';
import type {
  AuditRow, DenylistRow, EvidenceRow, FindingRow, FingerprintRow, JobRow, MessageRow, PrRow, RouteRow, RouteSource, RouteStatus,
  RunRow, TicketEventRow, TicketRow, VerdictRow, VerificationRow,
} from './rows.ts';

export type ConfidenceLabelValue = 'confirmed' | 'flaky' | 'unconfirmed';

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
    /** The fact ids a run's {{notes.environment}} slot came from (migration 0004). */
    setFactIds(id: string, factIds: string[]): void;
  };
  tickets: {
    get(id: string): TicketRow | undefined;
    list(opts?: { state?: string; limit?: number }): TicketRow[];
    events(id: string): TicketEventRow[];
    verdicts(id: string): VerdictRow[];
    /** Non-state columns only (state belongs to core/board). */
    setReproScript(id: string, uri: string | null): void;
    setExternal(id: string, e: { tracker: string; externalId: string; url: string }): void;
    /** Tickets changed at or after `since` (ISO, inclusive: timestamps are millisecond-grained), oldest first (tracker push). */
    changedSince(since: string | null): TicketRow[];
    byExternal(tracker: string, externalId: string): TicketRow | undefined;
  };
  verdicts: {
    recent(opts?: { verdict?: string; limit?: number }): VerdictRow[];
  };
  fingerprints: {
    get(fp: string): FingerprintRow | undefined;
    /** First sighting inserts the row; later sightings bump seen_count and last_seen_at. */
    record(fp: string, findingId: string): FingerprintRow;
    setTicket(fp: string, ticketId: string): void;
  };
  messages: {
    get(id: string): MessageRow | undefined;
    insert(m: { id?: string; channel: 'email' | 'sms'; sink: string; externalId?: string | null; to: string; from?: string | null;
      subject?: string | null; receivedAt?: string; rawUri: string; runId?: string | null }): string;
    list(q: { sink?: string; channel?: 'email' | 'sms'; to?: string; since?: string; runId?: string }): MessageRow[];
    deleteTo(sink: string, to: string): number;
    /** Records which run captured a message (the SMS webhook writes rows before any run). */
    setRun(id: string, runId: string): void;
  };
  prs: {
    get(id: string): PrRow | undefined;
    list(opts?: { state?: string }): PrRow[];
    byTicket(ticketId: string): PrRow[];
    insert(p: { ticketId: string; repo: string; branch: string; number: number | null; url: string | null; state: PrRow['state'];
      changedLines: number | null; baseSha: string | null; headSha: string | null }): string;
    update(id: string, p: Partial<Pick<PrRow, 'state' | 'number' | 'url' | 'revision_rounds' | 'changed_lines' | 'head_sha' | 'merged_at' | 'merge_sha' | 'rechecked_at'>>): void;
    /** PRs a person still has to look at or that are still being worked on. */
    openCount(): number;
  };
  verifications: {
    insert(v: { prId: string; headSha: string; check: string; passed: boolean; detail: string | null }): string;
    forPr(prId: string, headSha?: string): VerificationRow[];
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
    byTicket(ticketId: string): FindingRow[];
    /** Findings classify has not looked at yet: no label and no ticket, oldest first. */
    unlabelled(limit?: number): FindingRow[];
    label(id: string, l: { label: ConfidenceLabelValue; replaysTotal: number; replaysPresent: number }): void;
    link(id: string, ticketId: string): void;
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
      setFactIds(id, factIds) {
        db.run('UPDATE runs SET fact_ids = :f WHERE id = :id', { id, f: factIds.length ? JSON.stringify(factIds) : null });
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
      setReproScript(id, uri) { db.run('UPDATE tickets SET repro_script_uri = :uri, updated_at = :at WHERE id = :id', { id, uri, at: iso() }); },
      setExternal(id, e) {
        // updated_at is left alone: recording the mirror is not a change to push back.
        db.run('UPDATE tickets SET external_tracker = :t, external_id = :x, external_url = :u WHERE id = :id',
          { id, t: e.tracker, x: e.externalId, u: e.url });
      },
      changedSince: (since) => db.all<TicketRow>(
        `SELECT * FROM tickets ${since ? 'WHERE updated_at >= :since' : ''} ORDER BY updated_at, id`, { since }),
      byExternal: (tracker, externalId) => db.get<TicketRow>(
        'SELECT * FROM tickets WHERE external_tracker = :t AND external_id = :x', { t: tracker, x: externalId }),
    },
    verdicts: {
      recent: (opts = {}) => db.all<VerdictRow>(
        `SELECT * FROM verdicts ${opts.verdict ? 'WHERE verdict = :verdict' : ''} ORDER BY created_at DESC, id DESC LIMIT :limit`,
        { verdict: opts.verdict, limit: opts.limit ?? 5 }),
    },
    fingerprints: {
      get: (fp) => db.get<FingerprintRow>('SELECT * FROM fingerprints WHERE fingerprint = :fp', { fp }),
      record(fp, findingId) {
        db.run(`INSERT INTO fingerprints (fingerprint, first_finding_id, seen_count, last_seen_at) VALUES (:fp, :f, 1, :at)
          ON CONFLICT(fingerprint) DO UPDATE SET seen_count = seen_count + 1, last_seen_at = excluded.last_seen_at`,
        { fp, f: findingId, at: iso() });
        return db.get<FingerprintRow>('SELECT * FROM fingerprints WHERE fingerprint = :fp', { fp })!;
      },
      setTicket(fp, ticketId) { db.run('UPDATE fingerprints SET ticket_id = :t WHERE fingerprint = :fp', { fp, t: ticketId }); },
    },
    messages: {
      get: (id) => db.get<MessageRow>('SELECT * FROM messages WHERE id = :id', { id }),
      insert(m) {
        const id = m.id ?? ulid();
        db.run(`INSERT INTO messages (id, channel, sink, external_id, to_addr, from_addr, subject, received_at, raw_uri, run_id)
          VALUES (:id, :channel, :sink, :ext, :to, :from, :subject, :at, :raw, :run)`, {
          id, channel: m.channel, sink: m.sink, ext: m.externalId ?? null, to: m.to, from: m.from ?? null,
          subject: m.subject ?? null, at: m.receivedAt ?? iso(), raw: m.rawUri, run: m.runId ?? null,
        });
        return id;
      },
      list(q) {
        const where: string[] = [];
        if (q.sink) where.push('sink = :sink');
        if (q.channel) where.push('channel = :channel');
        if (q.to) where.push('lower(to_addr) = lower(:to)');
        if (q.since) where.push('received_at >= :since');
        if (q.runId) where.push('run_id = :run');
        return db.all<MessageRow>(`SELECT * FROM messages ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY received_at, id`,
          { sink: q.sink, channel: q.channel, to: q.to, since: q.since, run: q.runId });
      },
      setRun(id, runId) { db.run('UPDATE messages SET run_id = :r WHERE id = :id', { id, r: runId }); },
      deleteTo: (sink, to) => db.run('DELETE FROM messages WHERE sink = :sink AND lower(to_addr) = lower(:to) AND run_id IS NULL',
        { sink, to }).changes,
    },
    prs: {
      get: (id) => db.get<PrRow>('SELECT * FROM prs WHERE id = :id', { id }),
      list: (opts = {}) => db.all<PrRow>(
        `SELECT * FROM prs ${opts.state ? 'WHERE state = :state' : ''} ORDER BY created_at`, { state: opts.state }),
      byTicket: (ticketId) => db.all<PrRow>('SELECT * FROM prs WHERE ticket_id = :ticketId ORDER BY created_at', { ticketId }),
      insert(p) {
        const id = ulid();
        db.run(`INSERT INTO prs (id, ticket_id, repo, branch, number, url, state, changed_lines, base_sha, head_sha, created_at)
          VALUES (:id, :ticket, :repo, :branch, :number, :url, :state, :lines, :base, :head, :at)`, {
          id, ticket: p.ticketId, repo: p.repo, branch: p.branch, number: p.number, url: p.url, state: p.state,
          lines: p.changedLines, base: p.baseSha, head: p.headSha, at: iso(),
        });
        return id;
      },
      update(id, p) {
        const keys = Object.keys(p) as (keyof typeof p)[];
        if (!keys.length) return;
        db.run(`UPDATE prs SET ${keys.map((k) => `${k} = :${k}`).join(', ')} WHERE id = :id`, { id, ...p });
      },
      openCount: () => db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM prs WHERE state IN ('draft','verifying','ready','changes_requested')`)?.n ?? 0,
    },
    verifications: {
      insert(v) {
        const id = ulid();
        db.run(`INSERT INTO verifications (id, pr_id, head_sha, check_name, passed, detail, created_at)
          VALUES (:id, :pr, :sha, :check, :passed, :detail, :at)`, {
          id, pr: v.prId, sha: v.headSha, check: v.check, passed: v.passed ? 1 : 0, detail: v.detail, at: iso() });
        return id;
      },
      forPr: (prId, headSha) => db.all<VerificationRow>(
        `SELECT * FROM verifications WHERE pr_id = :prId ${headSha ? 'AND head_sha = :headSha' : ''} ORDER BY created_at, id`, { prId, headSha }),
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
      byTicket: (ticketId) => db.all<FindingRow>('SELECT * FROM findings WHERE ticket_id = :t ORDER BY created_at, id', { t: ticketId }),
      unlabelled: (limit = 1000) => db.all<FindingRow>(
        'SELECT * FROM findings WHERE confidence_label IS NULL AND ticket_id IS NULL ORDER BY created_at, id LIMIT :limit', { limit }),
      label(id, l) {
        db.run('UPDATE findings SET confidence_label = :l, replays_total = :t, replays_present = :p WHERE id = :id',
          { id, l: l.label, t: l.replaysTotal, p: l.replaysPresent });
      },
      link(id, ticketId) { db.run('UPDATE findings SET ticket_id = :t WHERE id = :id', { id, t: ticketId }); },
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
