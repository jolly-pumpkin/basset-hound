-- M7 operations (technical design, "Jobs": recheck; design addenda 5 and 41).
ALTER TABLE prs ADD COLUMN merge_sha TEXT;          -- the merge commit, from the code host
ALTER TABLE prs ADD COLUMN rechecked_at TEXT;       -- when recheck ran (once per merged PR)
-- A bug still present after its fix merged gets a new ticket linked to the old one; merged stays terminal.
ALTER TABLE tickets ADD COLUMN regression_of TEXT REFERENCES tickets(id);
