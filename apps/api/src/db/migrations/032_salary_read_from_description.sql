-- Where a job's salary comes from (#360). NULL: its source gave it, or there is none. Otherwise
-- CodeHired read it in the description (apps/api/src/ingest/salary.ts), as a 'year' or an 'hour'
-- rate; `salary_min` and `salary_max` are yearly either way (2,080 hours). Later rules may correct
-- what was read, never what a source gave. How far the stored jobs were read is in `job_tagging`.
ALTER TABLE jobs ADD COLUMN salary_read_as TEXT;
