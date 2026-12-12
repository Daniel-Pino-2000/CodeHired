-- Nothing the agent keeps about a user may outlive their account (#156). Safe to run twice.

-- Fit-check answers from before #151 (019): reasons and findings that can quote resume lines,
-- keyed by a hash nothing can trace back to a user. The agent no longer reads or writes them, so
-- nothing else would delete them. The table stays, empty, so a rolled-back deploy still finds it.
DELETE FROM agent_fit_checks;

-- Pending saves get the user's id, so DELETE /me removes those of every session, not only the
-- current one. SQLite can't add a column only if it's missing, so the table is made again: its
-- rows are confirmations that expire within 10 minutes, and losing them only means asking the
-- agent again. `user_id` may be null so a rolled-back agent, which doesn't set it, can still save.
DROP TABLE IF EXISTS agent_pending_actions;
CREATE TABLE agent_pending_actions (
  id          TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  user_id     INTEGER REFERENCES users (id) ON DELETE CASCADE,
  application TEXT NOT NULL,
  summary     TEXT NOT NULL,
  expires_at  REAL NOT NULL,
  used_at     REAL
);
