-- 0001_init.sql: copied verbatim from the technical design ("SQLite schema"),
-- plus the audit_log triggers the design requires ("a trigger rejects UPDATE and DELETE on it").

CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

-- singleton settings: kill switch, daemon lock, paused modes
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE prompt_versions (
  hash TEXT PRIMARY KEY,            -- sha256 of rendered template without job inputs
  role TEXT NOT NULL, template_path TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,               -- crawl.ui, classify, fix, ...
  subject TEXT,                     -- ticket id, pr id, route id, surface name
  dedupe_key TEXT NOT NULL,         -- kind || ':' || subject, or kind || ':' || slot time
  params TEXT NOT NULL DEFAULT '{}',-- JSON
  state TEXT NOT NULL CHECK (state IN ('queued','running','done','failed','dead','cancelled')),
  priority INTEGER NOT NULL DEFAULT 0,
  not_before TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  lease_owner TEXT, lease_until TEXT,
  created_by TEXT NOT NULL,         -- scheduler | cli:<user> | job:<id>
  created_at TEXT NOT NULL, finished_at TEXT, error TEXT);
CREATE UNIQUE INDEX jobs_active_dedupe ON jobs(dedupe_key) WHERE state IN ('queued','running');
CREATE INDEX jobs_claim ON jobs(state, kind, priority DESC, not_before, created_at);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  role TEXT NOT NULL, harness TEXT, model TEXT, mode TEXT,
  prompt_hash TEXT REFERENCES prompt_versions(hash),
  started_at TEXT NOT NULL, ended_at TEXT,
  outcome TEXT CHECK (outcome IN ('done','nothing_found','refused','failed','timeout')),
  refusal_code TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, wall_ms INTEGER,
  transcript_uri TEXT, result_json TEXT);
CREATE INDEX runs_role_time ON runs(role, started_at);

CREATE TABLE routes (
  id TEXT PRIMARY KEY,
  path_template TEXT NOT NULL UNIQUE,   -- /users/:id
  title TEXT, source TEXT NOT NULL CHECK (source IN ('sitemap','manifest','seed','pinned','explore','crawl','traffic')),
  status TEXT NOT NULL CHECK (status IN ('pinned','active','discovered','gone','excluded')),
  roles TEXT NOT NULL DEFAULT '[]',     -- JSON array of account roles that reach it
  tasks TEXT NOT NULL DEFAULT '[]',     -- JSON candidate customer tasks
  weight REAL NOT NULL DEFAULT 1.0,
  last_visited_at TEXT, consecutive_404 INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, reviewed_at TEXT);

CREATE TABLE denylist (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('selector','route','host')),
  pattern TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('proposed','active','rejected')),
  source TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(kind, pattern));

CREATE TABLE evidence (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL, uri TEXT NOT NULL, mime TEXT NOT NULL, caption TEXT,
  sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE findings (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
  route_id TEXT REFERENCES routes(id),
  surface TEXT NOT NULL CHECK (surface IN ('ui','email','sms')),
  source TEXT NOT NULL CHECK (source IN ('signal','probe','ai')),
  kind TEXT NOT NULL,               -- console_error, double_submit, blocker, raw_template_tag, ...
  title TEXT NOT NULL, expected TEXT, observed TEXT NOT NULL,
  repro_steps TEXT NOT NULL,        -- JSON array of recorded actions
  severity TEXT, model_confidence REAL,
  confidence_label TEXT CHECK (confidence_label IN ('confirmed','flaky','unconfirmed')),
  replays_total INTEGER NOT NULL DEFAULT 0, replays_present INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT, ticket_id TEXT REFERENCES tickets(id),
  evidence_ids TEXT NOT NULL,       -- JSON array, must be non-empty
  created_at TEXT NOT NULL);
CREATE INDEX findings_fp ON findings(fingerprint);

CREATE TABLE fingerprints (
  fingerprint TEXT PRIMARY KEY, first_finding_id TEXT NOT NULL REFERENCES findings(id),
  ticket_id TEXT REFERENCES tickets(id), seen_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY, title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('new','triage','ready_to_fix','fixing','verifying',
    'in_review','needs_human','merged','archived','wont_fix')),
  severity TEXT, surface TEXT NOT NULL, route_id TEXT REFERENCES routes(id),
  primary_finding_id TEXT NOT NULL REFERENCES findings(id),
  duplicate_of TEXT REFERENCES tickets(id),
  repro_script_uri TEXT,            -- compiled Playwright script for confirmed repros
  external_tracker TEXT, external_id TEXT, external_url TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX tickets_state ON tickets(state, created_at);

CREATE TABLE ticket_events (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id),
  from_state TEXT, to_state TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT,
  created_at TEXT NOT NULL);

CREATE TABLE verdicts (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id),
  verdict TEXT NOT NULL CHECK (verdict IN ('accepted','rejected','duplicate','wont_fix')),
  reason TEXT NOT NULL, decided_by TEXT NOT NULL, source TEXT NOT NULL,  -- cli | ui | tracker
  created_at TEXT NOT NULL);

CREATE TABLE prs (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id),
  repo TEXT NOT NULL, branch TEXT NOT NULL, number INTEGER, url TEXT,
  state TEXT NOT NULL CHECK (state IN ('draft','verifying','ready','changes_requested',
    'merged','closed')),
  revision_rounds INTEGER NOT NULL DEFAULT 0, changed_lines INTEGER,
  base_sha TEXT, head_sha TEXT, created_at TEXT NOT NULL, merged_at TEXT);

CREATE TABLE verifications (
  id TEXT PRIMARY KEY, pr_id TEXT NOT NULL REFERENCES prs(id), head_sha TEXT NOT NULL,
  check_name TEXT NOT NULL,         -- no_weakened_tests, fail_first, suite, ci, scope, repro_gone, review_pr
  passed INTEGER NOT NULL, detail TEXT, created_at TEXT NOT NULL);

CREATE TABLE messages (             -- captured email/SMS, including built-in SMS sink
  id TEXT PRIMARY KEY, channel TEXT NOT NULL CHECK (channel IN ('email','sms')),
  sink TEXT NOT NULL, external_id TEXT, to_addr TEXT NOT NULL, from_addr TEXT,
  subject TEXT, received_at TEXT NOT NULL, raw_uri TEXT NOT NULL, run_id TEXT REFERENCES runs(id));

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, subject TEXT, detail TEXT);


CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
