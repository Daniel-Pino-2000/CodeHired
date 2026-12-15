-- Email verification (#182).
--
-- `email_verified_at`: when the user opened the link we emailed them; null until then.
-- `verify_by`: until then an unverified account keeps job alerts, the digest and the AI features.
--   Accounts that exist when this ships get 14 days (decided 2026-12-14); a new account gets none,
--   unless the server couldn't email it a link.
-- `verification_sent_at`: when the last verification email went out. `pnpm verification-emails`
--   sends one to every existing account that has none yet, a batch per run, under the daily email
--   limit.
ALTER TABLE users ADD COLUMN email_verified_at TEXT;
ALTER TABLE users ADD COLUMN verify_by TEXT;
ALTER TABLE users ADD COLUMN verification_sent_at TEXT;
UPDATE users SET verify_by = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+14 days');

-- The links' tokens. Only the SHA-256 hash of each is stored: the token itself is only in the
-- email. A token works once and expires after 24 hours; sending a new one deletes the old ones.
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user ON email_verification_tokens (user_id);
