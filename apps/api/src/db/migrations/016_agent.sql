-- The hosted agent's state (#127). The agent runs as a serverless function, so each request may
-- reach another instance: what must outlive a request lives here, shared by all of them. The
-- agent reaches these tables over Turso's HTTP API (apps/agent/codehired_agent/db.py, whose
-- SCHEMA must stay the same as this file; the agent's tests compare them).

-- Model tokens per UTC day, chats and fit checks together, for AGENT_DAILY_TOKEN_BUDGET
CREATE TABLE IF NOT EXISTS agent_daily_usage (
  day      TEXT PRIMARY KEY,
  tokens   INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0
);

-- Chat messages per user and UTC day, for AGENT_CHATS_PER_USER_PER_DAY
CREATE TABLE IF NOT EXISTS agent_user_chats (
  day     TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  chats   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);

-- Writes the agent proposed, waiting for the user's confirmation. `session_key` is the sha256 of
-- the session token, never the token; `application` is the exact POST /me/applications body
CREATE TABLE IF NOT EXISTS agent_pending_actions (
  id          TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  application TEXT NOT NULL,
  summary     TEXT NOT NULL,
  expires_at  REAL NOT NULL,
  used_at     REAL
);

-- Fit check answers by a hash of session, job, profile, prompt version and model
CREATE TABLE IF NOT EXISTS agent_fit_checks (
  key       TEXT PRIMARY KEY,
  result    TEXT NOT NULL,
  stored_at REAL NOT NULL
);
