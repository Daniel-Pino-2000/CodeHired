-- The fit check's reading of each posting (#151): the requirements the model found in one job's
-- description, quoted and checked by code, stored once and compared with every user's profile in
-- code. A row is found by the job, the sha256 of the description the model read and the prompt
-- version, so an edited posting or a new prompt is read again; `model` is the model that read it.
-- `findings` is the agent's JobRequirements JSON (apps/agent/codehired_agent/fitcheck.py). Rows
-- older than 30 days, and a job's readings of an older description, are deleted by the agent.
--
-- No foreign key to jobs: a row outlives nothing it needs, and the agent deletes old rows itself.
-- agent_fit_checks (016) is no longer used since this change; it is left for a later cleanup so a
-- rolled-back deploy still finds it.
CREATE TABLE IF NOT EXISTS agent_job_requirements (
  job_id           TEXT NOT NULL,
  description_hash TEXT NOT NULL,
  prompt_version   TEXT NOT NULL,
  model            TEXT NOT NULL,
  findings         TEXT NOT NULL,
  extracted_at     REAL NOT NULL,
  PRIMARY KEY (job_id, description_hash, prompt_version)
);

CREATE INDEX IF NOT EXISTS agent_job_requirements_extracted_at
  ON agent_job_requirements (extracted_at);
