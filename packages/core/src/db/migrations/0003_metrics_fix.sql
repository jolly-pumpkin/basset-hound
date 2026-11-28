-- 0003: metric view fixes found while building M4 (docs/architecture.md, "Metrics").
--
-- v_cost_per_accepted_bug: tickets whose primary finding came from a run with no harness (hard
-- signals collected during crawl.ui, timing probes) were dropped. They are now attributed to the
-- harness of the model run in the same job (crawl.ui's crawl_ui run), else to harness 'none'
-- (probe.timing runs no model, so it costs nothing).
DROP VIEW v_cost_per_accepted_bug;
CREATE VIEW v_cost_per_accepted_bug AS
WITH spend AS (
  SELECT harness, SUM(COALESCE(cost_usd, 0)) AS cost_usd FROM runs
  WHERE role IN ('explore', 'crawl_ui', 'crawl_notify', 'classify') AND harness IS NOT NULL GROUP BY harness),
attributed AS (
  SELECT lv.ticket_id AS ticket_id, COALESCE(r.harness,
    (SELECT r2.harness FROM runs r2 WHERE r2.job_id = r.job_id AND r2.harness IS NOT NULL
     ORDER BY r2.started_at, r2.id LIMIT 1), 'none') AS harness
  FROM v_latest_verdicts lv
  JOIN tickets t ON t.id = lv.ticket_id
  JOIN findings f ON f.id = t.primary_finding_id
  JOIN runs r ON r.id = f.run_id
  WHERE lv.verdict = 'accepted'),
accepted AS (SELECT harness, COUNT(DISTINCT ticket_id) AS accepted FROM attributed GROUP BY harness),
harnesses AS (SELECT harness FROM spend UNION SELECT harness FROM accepted)
SELECT h.harness AS harness, COALESCE(s.cost_usd, 0) AS cost_usd, COALESCE(a.accepted, 0) AS accepted,
  COALESCE(s.cost_usd, 0) / NULLIF(a.accepted, 0) AS cost_per_accepted_bug
FROM harnesses h LEFT JOIN spend s ON s.harness = h.harness LEFT JOIN accepted a ON a.harness = h.harness;

-- v_coverage: visited is 0, not NULL, when no route has been visited yet.
DROP VIEW v_coverage;
CREATE VIEW v_coverage AS
SELECT
  COALESCE(SUM(last_visited_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')), 0) AS visited,
  COUNT(*) AS routes,
  CAST(COALESCE(SUM(last_visited_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')), 0) AS REAL)
    / NULLIF(COUNT(*), 0) AS coverage
FROM routes WHERE status <> 'excluded';
