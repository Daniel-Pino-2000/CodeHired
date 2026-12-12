-- The daily digest of new jobs worth applying to (#134).
--
-- `digest_subscriptions`: users who asked for the digest email, and how often. No row: off (the
-- default), so nothing is sent to anyone who didn't ask. Jobs CodeHired first saw after
-- `last_sent_at` are the new ones; each digest moves it forward. `unsubscribe_token` lets the
-- email's link turn the digest off without signing in.
CREATE TABLE IF NOT EXISTS digest_subscriptions (
  user_id           INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  frequency         TEXT NOT NULL CHECK (frequency IN ('daily', 'weekly')),
  unsubscribe_token TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_sent_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- One digest per user and UTC day, so a rerun of the job never emails twice. `job_ids` is the
-- shortlist (JSON, best fit first) picked from the jobs first seen in (since, until]; the agent
-- reads those postings while the row is `pending`, then the email is sent from it.
-- `pending`: shortlisted, not sent yet (a failed send is retried on the next run that day);
-- `sent`; `empty`: nothing worth an email; `expired`: never sent that day (the email quota or the
-- mailer), so the next day's digest, starting from the same `last_sent_at`, covers its jobs.
CREATE TABLE IF NOT EXISTS digests (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day        TEXT NOT NULL,
  since      TEXT NOT NULL,
  until      TEXT NOT NULL,
  job_ids    TEXT NOT NULL,
  -- New jobs that used the profile's skills, of which `job_ids` are the best
  total      INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'empty', 'expired')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  sent_at    TEXT,
  UNIQUE (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_digests_status ON digests (status);
