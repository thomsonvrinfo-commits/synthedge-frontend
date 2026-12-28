-- 0009: per-connection sync lease.
-- sync_lock_until is a short lease taken (atomically) before a connection is synced and held
-- until the sync ends (plus an optional brief cooldown). It stops two simultaneous requests
-- (app open + manual refresh, two tabs, the cron) from syncing the same account at once, which
-- is how Deriv's per-IP / per-user request limits were being tripped.
-- Additive and nullable: safe on production data. The Worker also tolerates this column being
-- absent (it then runs unlocked) so deploy order does not matter.
ALTER TABLE broker_connections ADD COLUMN sync_lock_until TEXT;
