-- The full posting a user pasted for a job whose source shares only a short preview (#359). Theirs
-- alone: only their own fit check, tailoring and letter read it. It is never copied to `jobs`, the
-- search index or the vectors, nor to `agent_job_requirements`, which every user shares. So what the
-- agent read in it (the JobRequirements JSON, with quotes) is kept here, in `reading`: replacing or
-- removing the text, deleting the account and deleting the job each take both.
CREATE TABLE IF NOT EXISTS pasted_postings (
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  job_id     TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  reading    TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (user_id, job_id)
);

-- Deleting a job looks up its pasted texts by job
CREATE INDEX IF NOT EXISTS idx_pasted_postings_job_id ON pasted_postings (job_id);

-- How far the stored jobs were tagged again with the current technology dictionary (#359). One row:
-- `rules` is a hash of the dictionary's patterns, `last_rowid` the last row of `jobs` done with them
-- and `finished_at` when every one was. Changed rules start again (apps/api/src/ingest/retag.ts).
CREATE TABLE IF NOT EXISTS job_tagging (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  rules       TEXT NOT NULL,
  last_rowid  INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT
);
