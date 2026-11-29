-- The scout (technical design, "Onboarding scout").
-- `facts` is in the design's 0001_init.sql but was left out of this repo's 0001 when the scout was
-- deferred (design addendum 15). It is created here, verbatim from the design.
CREATE TABLE facts (                -- scout output: what code and prompts rely on
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('capability','login_recipe','logged_in_check','interruption',
    'readiness','notification','quirk','repo_setup')),
  account_role TEXT,                -- null = applies to all roles
  key TEXT NOT NULL,                -- e.g. harness:codex:tools, route:/team:readiness
  value TEXT NOT NULL,              -- JSON; placeholders only, never secrets
  note TEXT,                        -- one-line human-readable explanation
  status TEXT NOT NULL CHECK (status IN ('proposed','active','superseded','rejected')),
  verified_at TEXT, verify_detail TEXT,
  source_run_id TEXT REFERENCES runs(id),
  reviewed_by TEXT, reviewed_at TEXT, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX facts_active ON facts(kind, IFNULL(account_role,''), key) WHERE status = 'active';

-- The facts a role prompt's {{notes.environment}} slot was rendered from are recorded on the run.
ALTER TABLE runs ADD COLUMN fact_ids TEXT;   -- JSON array of facts.id, or NULL
