-- 0004: persist realized R and the exit reason on trades.
--
-- Before this migration the frontend sent `realized_r` but the column did not exist, so the value
-- was silently dropped on save. After a reload every trade's realizedR was null, which made the
-- Journal's Expectancy read 0R. Legacy rows stay NULL: the app reconstructs their realized R from
-- `result` + `rr` (Win -> planned RR, Loss -> -1R, Breakeven -> 0), exactly what the old engine produced.
--
-- exit_reason: how the trade closed — 'TP' | 'SL' | 'MANUAL' (NULL for older rows).
-- It is separate from `result`: a stop moved into profit and hit is exit_reason 'SL', result 'Win'.

ALTER TABLE trades ADD COLUMN realized_r REAL;
ALTER TABLE trades ADD COLUMN exit_reason TEXT CHECK (exit_reason IS NULL OR exit_reason IN ('TP','SL','MANUAL'));
