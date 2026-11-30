-- Learned account creation (design addendum 49, target.account_creation).
-- 1. Two new fact kinds: account_recipe (key create:<role>) and retire_recipe (key retire:<role>).
--    SQLite cannot change a CHECK constraint in place, so `facts` is rebuilt with the same columns.
CREATE TABLE facts_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('capability','login_recipe','logged_in_check','interruption',
    'readiness','notification','quirk','repo_setup','account_recipe','retire_recipe')),
  account_role TEXT,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed','active','superseded','rejected')),
  verified_at TEXT, verify_detail TEXT,
  source_run_id TEXT REFERENCES runs(id),
  reviewed_by TEXT, reviewed_at TEXT, created_at TEXT NOT NULL);
INSERT INTO facts_new SELECT id, kind, account_role, key, value, note, status, verified_at, verify_detail,
  source_run_id, reviewed_by, reviewed_at, created_at FROM facts;
DROP TABLE facts;
ALTER TABLE facts_new RENAME TO facts;
CREATE UNIQUE INDEX facts_active ON facts(kind, IFNULL(account_role,''), key) WHERE status = 'active';

-- 2. Accounts Basset created. No password column: passwords live only in 0600 files under
--    target.session.dir/accounts/ (security.md, "Created test accounts"). Username and email are
--    kept so a person can find and clean up an account.
CREATE TABLE provisioned_accounts (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  label TEXT NOT NULL,                -- {{new.label}}: the non-secret tag the recipe typed
  email TEXT,
  username TEXT,
  notify INTEGER NOT NULL DEFAULT 0,  -- 1 = its email is in the sink allowlist (may receive mail)
  created_at TEXT NOT NULL,
  created_by_job TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','live','exposed','retired','retire_failed','orphaned')),
  retired_at TEXT,
  last_used_at TEXT);
CREATE INDEX provisioned_accounts_status ON provisioned_accounts(status);
CREATE INDEX provisioned_accounts_role ON provisioned_accounts(role, status);
