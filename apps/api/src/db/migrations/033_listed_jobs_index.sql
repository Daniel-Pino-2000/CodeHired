-- A small index of the listed jobs, so that counting and filtering them never reads the table (#415).
--
-- The rows of `jobs` hold whole descriptions. Counting the listed ones read all of them: 13 to 17
-- seconds on Turso once they were no longer in its memory. Here are only the listed jobs (the
-- constant conditions of LISTED in models/listed.ts) and only the columns that LISTED, the filters
-- of GET /jobs and the companies' counts compare, in the order of the list: newest first, then id.
-- A filter on another column makes every count read the table again: add the column here too.

-- Reads what the index is made from before anything is locked. Creating the index reads the whole
-- table while it holds the database, which takes as long as the slow count when nothing is in
-- memory, and about a second right after this.
SELECT COUNT(*) FROM jobs WHERE closed_at IS NULL AND duplicate_of IS NULL AND +company_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_jobs_listed ON jobs (
  created_at DESC, id, company_id, closes_at, source,
  workplace, level, employment_type, state, salary_min, salary_max, technologies
) WHERE closed_at IS NULL AND duplicate_of IS NULL;
