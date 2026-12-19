-- Sentence embeddings (#233): one vector per listed job and per uploaded resume, from a small open
-- model CodeHired runs itself (apps/api/src/embeddings/models.ts). libSQL's native vector type:
-- F32_BLOB(384) is 384 little-endian float32s, and the vector index makes `vector_top_k` an
-- approximate nearest-neighbour search instead of a scan of every row. Cosine distance: the
-- vectors are unit length, so 1 - distance is their cosine similarity.
--
-- `model` names the model, its revision and quantization, so a vector is never compared with one
-- from another model. `text_hash` says which text was embedded: for a job, the version of the text
-- it is built from and the job's `content_hash` (so only new or changed jobs are embedded again by
-- `pnpm embed`, in the Ingest workflow); for a resume, the sha256 of its text.
--
-- Only listed jobs have a vector: `pnpm embed` deletes those of jobs that closed, became a copy
-- or were deleted (foreign keys are not enforced, so the REFERENCES clause documents the link).
CREATE TABLE IF NOT EXISTS job_embeddings (
  job_id      TEXT PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  text_hash   TEXT NOT NULL,
  embedding   F32_BLOB(384) NOT NULL,
  embedded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS job_embeddings_vector
  ON job_embeddings (libsql_vector_idx(embedding, 'metric=cosine'));

-- The resume's vector: made by the API when the resume is uploaded (or on its first use, for
-- resumes uploaded before this), from `resumes.text`. Deleted with the resume.
CREATE TABLE IF NOT EXISTS resume_embeddings (
  user_id     INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  text_hash   TEXT NOT NULL,
  embedding   F32_BLOB(384) NOT NULL,
  embedded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
