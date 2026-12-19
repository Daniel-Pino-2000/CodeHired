-- How users treat the agent's tailoring suggestions, and their thumbs up or down (#234), for the
-- admin page at /admin/ai and the eval loop (docs/agent_eval.md, "From user reports to eval cases").
--
-- Anonymous, like agent_model_calls (026): no resume or letter text and no user id. An edit is
-- stored as its edit distance (computed in the browser, so the text never leaves it), and the
-- short text columns hold names the code picks; the CHECKs refuse anything else. `at` is rounded
-- down to the hour. `result_key` is a random key the browser makes for one result, so a later
-- download replaces that result's earlier outcomes; it names no user and no request.
-- The agent writes the rows (apps/agent/codehired_agent/feedback.py); the Ingest workflow's
-- digest-read prunes them after 365 days or past 100,000 rows.
CREATE TABLE IF NOT EXISTS agent_feedback (
  id             INTEGER PRIMARY KEY,
  -- Unix time in seconds, rounded down to the hour
  at             REAL NOT NULL,
  feature        TEXT NOT NULL CHECK (feature IN ('tailor', 'strengthen', 'fit-check')),
  result_key     TEXT NOT NULL CHECK (length(result_key) BETWEEN 12 AND 24),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) <= 16),
  model          TEXT NOT NULL CHECK (length(model) <= 100),
  -- What the row is about: a suggestion by its kind (replace, add, skills), a paragraph of the
  -- cover letter, the whole letter (regenerated), or the whole result (a thumb)
  part           TEXT NOT NULL
    CHECK (part IN ('replace', 'add', 'skills', 'paragraph', 'letter', 'result')),
  outcome        TEXT NOT NULL
    CHECK (outcome IN ('kept', 'edited', 'rejected', 'regenerated', 'up', 'down')),
  -- An edited suggestion or paragraph: characters inserted, deleted or changed
  edit_distance  INTEGER CHECK (edit_distance IS NULL OR edit_distance BETWEEN 0 AND 10000),
  -- A thumb down's one optional reason chip
  reason         TEXT CHECK (reason IS NULL OR reason IN ('invented', 'generic', 'tone'))
);
CREATE INDEX IF NOT EXISTS agent_feedback_at ON agent_feedback (at);
CREATE INDEX IF NOT EXISTS agent_feedback_result ON agent_feedback (result_key);
