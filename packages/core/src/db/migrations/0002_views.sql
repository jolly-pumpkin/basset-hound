-- 0002_views.sql: metric views (technical design, "SQLite schema" > Views).
-- Windows: precision and duplicate rate over 14 days, coverage over 7 days.
-- Only each ticket's latest verdict counts, so a reversed decision is not double counted.

CREATE VIEW v_latest_verdicts AS
SELECT v.* FROM verdicts v
WHERE v.id = (SELECT v2.id FROM verdicts v2 WHERE v2.ticket_id = v.ticket_id
              ORDER BY v2.created_at DESC, v2.id DESC LIMIT 1);

-- accepted / (accepted + rejected) by crawler role and mode, 14 days
CREATE VIEW v_precision AS
SELECT r.role AS role, r.mode AS mode,
  SUM(lv.verdict = 'accepted') AS accepted,
  SUM(lv.verdict = 'rejected') AS rejected,
  SUM(lv.verdict IN ('accepted', 'rejected')) AS verdicts,
  CAST(SUM(lv.verdict = 'accepted') AS REAL)
    / NULLIF(SUM(lv.verdict IN ('accepted', 'rejected')), 0) AS precision
FROM v_latest_verdicts lv
JOIN tickets t ON t.id = lv.ticket_id
JOIN findings f ON f.id = t.primary_finding_id
JOIN runs r ON r.id = f.run_id
WHERE lv.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-14 days')
GROUP BY r.role, r.mode;

-- duplicate verdicts / all verdicts, 14 days
CREATE VIEW v_duplicate_rate AS
SELECT
  SUM(lv.verdict = 'duplicate') AS duplicates,
  COUNT(*) AS verdicts,
  CAST(SUM(lv.verdict = 'duplicate') AS REAL) / NULLIF(COUNT(*), 0) AS duplicate_rate
FROM v_latest_verdicts lv
WHERE lv.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-14 days');

-- merged / attempted fix runs, with refusals by code
CREATE VIEW v_fixer_yield AS
SELECT
  (SELECT COUNT(*) FROM runs WHERE role = 'fix') AS attempted,
  (SELECT COUNT(*) FROM prs WHERE state = 'merged') AS merged,
  CAST((SELECT COUNT(*) FROM prs WHERE state = 'merged') AS REAL)
    / NULLIF((SELECT COUNT(*) FROM runs WHERE role = 'fix'), 0) AS yield,
  (SELECT COUNT(*) FROM runs WHERE role = 'fix' AND outcome = 'refused') AS refused,
  (SELECT json_group_object(code, n) FROM (
     SELECT refusal_code AS code, COUNT(*) AS n FROM runs
     WHERE role = 'fix' AND outcome = 'refused' AND refusal_code IS NOT NULL
     GROUP BY refusal_code)) AS refusals_by_code;

-- spend on finding roles per harness / tickets accepted whose primary finding came from that harness
CREATE VIEW v_cost_per_accepted_bug AS
WITH spend AS (
  SELECT harness, SUM(COALESCE(cost_usd, 0)) AS cost_usd FROM runs
  WHERE role IN ('explore', 'crawl_ui', 'crawl_notify', 'classify') GROUP BY harness),
accepted AS (
  SELECT r.harness AS harness, COUNT(DISTINCT lv.ticket_id) AS accepted
  FROM v_latest_verdicts lv
  JOIN tickets t ON t.id = lv.ticket_id
  JOIN findings f ON f.id = t.primary_finding_id
  JOIN runs r ON r.id = f.run_id
  WHERE lv.verdict = 'accepted' GROUP BY r.harness)
SELECT s.harness AS harness, s.cost_usd AS cost_usd, COALESCE(a.accepted, 0) AS accepted,
  s.cost_usd / NULLIF(a.accepted, 0) AS cost_per_accepted_bug
FROM spend s LEFT JOIN accepted a ON a.harness IS s.harness;

-- spend on fix/revise runs per harness / merged PRs whose ticket that harness worked on
CREATE VIEW v_cost_per_merged_pr AS
WITH spend AS (
  SELECT harness, SUM(COALESCE(cost_usd, 0)) AS cost_usd FROM runs
  WHERE role IN ('fix', 'revise') GROUP BY harness),
merged AS (
  SELECT r.harness AS harness, COUNT(DISTINCT p.id) AS merged
  FROM prs p
  JOIN jobs j ON j.subject = p.ticket_id AND j.kind = 'fix'
  JOIN runs r ON r.job_id = j.id
  WHERE p.state = 'merged' GROUP BY r.harness)
SELECT s.harness AS harness, s.cost_usd AS cost_usd, COALESCE(m.merged, 0) AS merged,
  s.cost_usd / NULLIF(m.merged, 0) AS cost_per_merged_pr
FROM spend s LEFT JOIN merged m ON m.harness IS s.harness;

-- tickets waiting on humans, PRs ready, median hours from entering triage to a verdict
CREATE VIEW v_human_load AS
WITH decisions AS (
  SELECT (julianday(lv.created_at) - julianday(e.created_at)) * 24.0 AS hours
  FROM v_latest_verdicts lv
  JOIN ticket_events e ON e.ticket_id = lv.ticket_id AND e.to_state = 'triage'
  WHERE e.id = (SELECT e2.id FROM ticket_events e2 WHERE e2.ticket_id = lv.ticket_id
                AND e2.to_state = 'triage' ORDER BY e2.created_at, e2.id LIMIT 1)),
ordered AS (
  SELECT hours, ROW_NUMBER() OVER (ORDER BY hours) AS rn, COUNT(*) OVER () AS n FROM decisions)
SELECT
  (SELECT COUNT(*) FROM tickets WHERE state = 'triage') AS in_triage,
  (SELECT COUNT(*) FROM tickets WHERE state = 'needs_human') AS needs_human,
  (SELECT COUNT(*) FROM prs WHERE state = 'ready') AS prs_ready,
  (SELECT AVG(hours) FROM ordered WHERE rn IN ((n + 1) / 2, (n + 2) / 2)) AS median_hours_to_decision;

-- share of non-excluded routes visited in the last 7 days
CREATE VIEW v_coverage AS
SELECT
  SUM(last_visited_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')) AS visited,
  COUNT(*) AS routes,
  CAST(SUM(last_visited_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')) AS REAL)
    / NULLIF(COUNT(*), 0) AS coverage
FROM routes WHERE status <> 'excluded';
