-- Facts the user adds to their resume by answering the agent's gap questions (#135): "The posting
-- requires Kubernetes; your resume doesn't mention it. Have you used it? Where?" One answer per
-- topic (a technology slug such as `kubernetes`, or `req-<hash>` for a requirement that is not a
-- technology), replaced when the user answers again. A skipped question stores nothing.
--
-- The tailoring workflow treats these answers like resume lines: a tailored document may say only
-- what the resume or an answer says. The user deletes an answer with DELETE /me/resume/facts/:topic.
CREATE TABLE IF NOT EXISTS resume_facts (
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  topic      TEXT NOT NULL,
  question   TEXT NOT NULL,
  answer     TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (user_id, topic)
);
