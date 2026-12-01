-- 0006: first-party product usage events (starting with the Auto-Backtest feature).
--
-- One row per event, e.g. 'auto_backtest_run' with the settings used and a short result summary in `props`
-- (JSON text). It answers "who is using the feature, how often, with what settings", and it feeds the
-- admin-only stats endpoint GET /usage/stats. No candle data or trade lists are stored here.
--
-- created_by_id follows the same convention as the other user-owned tables, so account deletion removes
-- a user's events with the same `del("usage_events")` batch.

CREATE TABLE usage_events (
  id             TEXT PRIMARY KEY,
  created_by_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event          TEXT NOT NULL,
  props          TEXT,
  created_date   TEXT NOT NULL
);
CREATE INDEX idx_usage_events_event_date ON usage_events(event, created_date);
CREATE INDEX idx_usage_events_owner_date ON usage_events(created_by_id, created_date);
