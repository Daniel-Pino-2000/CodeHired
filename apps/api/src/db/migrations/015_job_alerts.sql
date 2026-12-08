-- Email alerts for new matching jobs (#22).
--
-- `jobs.first_seen_at`: when CodeHired first stored the job. `created_at` can be the posting date,
-- days before a source lists the job, so it cannot tell which jobs are new since the last alert.
-- Rows stored before this migration get their `created_at`.
ALTER TABLE jobs ADD COLUMN first_seen_at TEXT;
UPDATE jobs SET first_seen_at = created_at;
CREATE INDEX IF NOT EXISTS idx_jobs_first_seen_at ON jobs (first_seen_at);

-- A user's saved search. `filters` holds GET /jobs filters as the search page's URL holds them
-- (`{"technology":"react,node","workplace":"remote"}`). Jobs first seen after `last_checked_at` are
-- the new ones; each alert email moves it forward. `unsubscribe_token` lets the email's link
-- remove the alert without signing in.
CREATE TABLE IF NOT EXISTS saved_searches (
  id                INTEGER PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  filters           TEXT NOT NULL,
  frequency         TEXT NOT NULL DEFAULT 'daily' CHECK (frequency IN ('daily', 'weekly')),
  unsubscribe_token TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_checked_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE (user_id, filters)
);
CREATE INDEX IF NOT EXISTS idx_saved_searches_last_checked ON saved_searches (last_checked_at);
