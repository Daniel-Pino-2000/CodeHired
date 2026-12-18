-- One row per model call the agent makes in production (#232), for the admin page at /admin/ai.
--
-- An anonymous call record only: no prompt or response text, no resume content and no user id.
-- The short text columns hold names the code picks (the feature, the call's step, the prompt
-- version, the model and the outcome), and the CHECKs keep them short, so no prose fits.
-- The agent writes the rows (apps/agent/codehired_agent/monitoring.py); the Ingest workflow's
-- digest-read prunes them after 90 days or past 100,000 rows.
CREATE TABLE IF NOT EXISTS agent_model_calls (
  id               INTEGER PRIMARY KEY,
  -- Unix time in seconds, when the call started
  at               REAL NOT NULL,
  -- chat, fit-check, tailor-questions, tailor, strengthen, resume-parse, digest-read
  feature          TEXT NOT NULL CHECK (length(feature) <= 32),
  -- The structured answer the call asked for (fit_check, tailoring, verification...), or `tools`
  -- for a chat step; `none` for a request refused before any call (paused)
  step             TEXT NOT NULL CHECK (length(step) <= 32),
  prompt_version   TEXT NOT NULL CHECK (length(prompt_version) <= 16),
  model            TEXT NOT NULL CHECK (length(model) <= 100),
  input_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens    INTEGER NOT NULL DEFAULT 0,
  -- Wall time of the call, the per-minute 429 waits included
  latency_ms       INTEGER NOT NULL DEFAULT 0,
  outcome          TEXT NOT NULL
    CHECK (outcome IN ('ok', 'rate-limited', 'daily-limit', 'error', 'paused')),
  -- Per-minute 429s waited out before the answer (providers/retry.py)
  retries          INTEGER NOT NULL DEFAULT 0,
  -- Tailoring and strengthening only, on the request's last call: lines the code checks and the
  -- verifier model removed from the document
  claims_removed   INTEGER,
  verifier_removed INTEGER
);
CREATE INDEX IF NOT EXISTS agent_model_calls_at ON agent_model_calls (at);
