-- An uploaded resume file (#114): one per user, a new upload replaces the old. The file itself
-- lives in a private Vercel Blob store under `blob_pathname` (resumes/<user id>/<random>.pdf);
-- this row keeps what the profile shows and the text read from the file. Deleting the row does not
-- delete the file: the API deletes it first (DELETE /me/resume; a future account deletion must call
-- removeResumeFiles in apps/api/src/controllers/resume.ts before removing the user).
--
-- `text` is the plain text extracted on upload, capped (`text_truncated` says so), with line
-- breaks kept between paragraphs. The agent scores fit from it (GET /me/resume/text), and a later
-- structured-resume step (#135) can parse it without opening the file again.
CREATE TABLE IF NOT EXISTS resumes (
  user_id        INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  blob_pathname  TEXT NOT NULL,
  file_name      TEXT NOT NULL,
  content_type   TEXT NOT NULL CHECK (content_type IN (
                   'application/pdf',
                   'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                 )),
  size_bytes     INTEGER NOT NULL CHECK (size_bytes > 0),
  text           TEXT NOT NULL DEFAULT '',
  text_truncated INTEGER NOT NULL DEFAULT 0 CHECK (text_truncated IN (0, 1)),
  uploaded_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
