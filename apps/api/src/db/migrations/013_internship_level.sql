-- Internships agree on level and contract (#108): ingestion now gives every internship the
-- 'intern' level and every intern-level job the 'internship' contract. This backfills the rows
-- stored before, so `level=intern` and `employmentType=internship` find the same jobs.
UPDATE jobs SET level = 'intern' WHERE employment_type = 'internship' AND level <> 'intern';
UPDATE jobs SET employment_type = 'internship' WHERE level = 'intern' AND employment_type <> 'internship';
