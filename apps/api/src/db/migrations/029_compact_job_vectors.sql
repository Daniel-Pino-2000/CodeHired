-- The job vectors in one small table (#354), to compare a search with every one of them instead of
-- reading the vector index of migration 027. That index took 80 KB per job and rewrote 1.5 MB for
-- every vector saved; and because its pages lie between those of `job_embeddings`, reading all the
-- vectors there means fetching 1.9 GB of file: 14 seconds on Turso.
--
-- F8_BLOB(384) keeps each number in 8 bits: about 400 bytes per vector instead of 1,536, and the
-- same precision@10 (docs/agent_eval.md). The columns mean the same as in `job_embeddings`, which
-- this table replaces: `pnpm embed` removes that one and its index, a few rows per transaction
-- (apps/api/src/embeddings/remove-old-vectors.ts).
CREATE TABLE IF NOT EXISTS job_vectors (
  id        INTEGER PRIMARY KEY,
  job_id    TEXT NOT NULL UNIQUE REFERENCES jobs (id) ON DELETE CASCADE,
  model     TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  embedding F8_BLOB(384) NOT NULL
);
