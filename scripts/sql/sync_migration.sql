-- Incremental sheet sync prerequisites
-- Removes exact duplicate punch rows (same employee, second, event type) so a unique index can enforce idempotency.
DELETE FROM raw_punches WHERE id NOT IN (
  SELECT MIN(id) FROM raw_punches GROUP BY employee_id, date_time, event_type
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_punches_unique ON raw_punches(employee_id, date_time, event_type);
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT
);
