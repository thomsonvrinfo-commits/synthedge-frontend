-- 0005: account deletion (the privacy policy promises it).
--
-- When a user deletes their account the Worker (POST /account/delete) removes every row of personal
-- data (trades, replay sessions, rules, profile, broker connections + trades, AI chats, sessions,
-- uploads) and anonymises the `users` row in place. The anonymised row and the user's payment
-- records are kept ONLY because accounting/audit records must survive and payment_records
-- references users(id). This table records that the deletion happened and when.

CREATE TABLE IF NOT EXISTS deleted_accounts (
  user_id       TEXT PRIMARY KEY,
  deleted_date  TEXT NOT NULL
);
