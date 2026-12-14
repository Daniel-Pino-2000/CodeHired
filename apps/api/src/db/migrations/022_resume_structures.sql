-- The uploaded resume as structured data (#135): roles with their bullets, education, skills and
-- other sections, as the user confirmed it after the agent read the file (POST /agent/resume/parse
-- reads it, PUT /me/resume/structured saves the reviewed version). One per user, for the upload
-- it was read from (`uploaded_at` is that file's resumes.uploaded_at): a new upload or removing the
-- file deletes it, so it never describes a file the user no longer has.
--
-- `data` is the StructuredResume JSON (packages/shared/api.d.ts). It is personal data: the API
-- never logs it, and only its owner reads it.
CREATE TABLE IF NOT EXISTS resume_structures (
  user_id     INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  uploaded_at TEXT NOT NULL,
  data        TEXT NOT NULL,
  reviewed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
