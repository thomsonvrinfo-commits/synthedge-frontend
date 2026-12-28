-- 0010: link broker-imported trades into the main Journal.
--
-- trades.broker_trade_ref  = id of the broker_trades row a Journal entry was created from.
--   NULL for manual / replay / CSV trades. The partial unique index guarantees one Journal entry
--   per broker trade, even if two syncs race.
-- broker_trades.journaled_at = when that broker trade was turned into a Journal entry. It is set
--   once and never cleared, so a trade the user deletes from the Journal is NOT recreated by the
--   next sync.
--
-- Additive and nullable: safe on production data, nothing existing is rewritten.
ALTER TABLE trades ADD COLUMN broker_trade_ref TEXT;
CREATE UNIQUE INDEX idx_trades_broker_trade_ref ON trades(broker_trade_ref) WHERE broker_trade_ref IS NOT NULL;
ALTER TABLE broker_trades ADD COLUMN journaled_at TEXT;
CREATE INDEX idx_broker_trades_unjournaled ON broker_trades(created_by_id, broker, account_id) WHERE journaled_at IS NULL;
