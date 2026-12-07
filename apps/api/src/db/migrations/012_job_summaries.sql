-- AI summaries of jobs (#19), written once the model has finished one. Each job is summarized at
-- most once, so the free tier's daily quota goes to jobs nobody has summarized yet. `model` is the
-- model id that wrote it. The row goes with its job.
CREATE TABLE IF NOT EXISTS job_summaries (
  job_id     TEXT PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
  summary    TEXT NOT NULL,
  model      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
