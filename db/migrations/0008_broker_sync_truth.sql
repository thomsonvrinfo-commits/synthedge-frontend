-- 0008: broker sync truthfulness, reconciliation and failure backoff.
--
-- broker_trades
--   data_quality : 'verified' = every field came from the broker's own
--                  per-contract / per-position data
--                  'partial'  = P&L, times and stake are real broker values but
--                  some fields (prices, symbol) could not be fetched yet; they
--                  stay NULL and are shown as "—", never as 0
--                  'imported' = parsed from a user-supplied MT5 statement file
--                  'legacy'   = written by the pre-0008 sync (Deriv rows from that
--                  sync have wrong P&L/symbol/prices). Legacy rows are re-fetched
--                  and upgraded automatically by the next sync / reconcile.
--   source       : 'auto' (API sync) | 'csv' (statement import)
--   contract_type: Deriv contract type (CALL, MULTUP, ACCU, ...)
--   stake        : Deriv buy price (what was risked)
--   synced_at    : when the broker-owned fields were last written
ALTER TABLE broker_trades ADD COLUMN data_quality TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE broker_trades ADD COLUMN source TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE broker_trades ADD COLUMN contract_type TEXT;
ALTER TABLE broker_trades ADD COLUMN stake REAL;
ALTER TABLE broker_trades ADD COLUMN synced_at TEXT;

-- broker_connections
--   consecutive_failures / next_retry_at : exponential backoff so a broken
--       connection stops burning Worker time (reset on success).
--   last_reconciled_at / recon_status / recon_detail : result of the last check
--       of stored trades against the broker's own history
--       ('unchecked' | 'ok' | 'partial' | 'mismatch' | 'error').
ALTER TABLE broker_connections ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broker_connections ADD COLUMN next_retry_at TEXT;
ALTER TABLE broker_connections ADD COLUMN last_reconciled_at TEXT;
ALTER TABLE broker_connections ADD COLUMN recon_status TEXT NOT NULL DEFAULT 'unchecked';
ALTER TABLE broker_connections ADD COLUMN recon_detail TEXT;

CREATE INDEX IF NOT EXISTS idx_broker_trades_account_closed ON broker_trades(broker, account_id, closed_at);
