-- Durable affiliate event outbox. This database remains separate from the affiliate Worker D1.
CREATE TABLE IF NOT EXISTS affiliate_events (
  id                TEXT PRIMARY KEY,
  event_type        TEXT NOT NULL CHECK (event_type IN ('signup', 'payment')),
  user_id           TEXT NOT NULL,
  ref_code          TEXT,
  payment_ref       TEXT,
  amount             REAL,
  plan               TEXT,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered')),
  attempts           INTEGER NOT NULL DEFAULT 0,
  next_attempt_at    TEXT NOT NULL,
  last_error         TEXT,
  created_date       TEXT NOT NULL,
  updated_date       TEXT NOT NULL,
  CHECK (
    (event_type = 'signup' AND ref_code IS NOT NULL AND payment_ref IS NULL AND amount IS NULL)
    OR
    (event_type = 'payment' AND ref_code IS NULL AND payment_ref IS NOT NULL AND amount > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_signup_user
  ON affiliate_events(user_id) WHERE event_type = 'signup';
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_payment_ref
  ON affiliate_events(payment_ref) WHERE event_type = 'payment';
CREATE INDEX IF NOT EXISTS idx_affiliate_events_pending
  ON affiliate_events(status, next_attempt_at, created_date);
