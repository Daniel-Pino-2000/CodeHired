import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, describe, test } from 'node:test'
import { createClient } from '@libsql/client'
import { runMigrations } from '../src/db/migrations.js'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

// A folder of migration files, as a URL with a trailing slash like the real one
async function migrationsDir (files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'codehired-migrations-'))
  tempDirs.push(dir)
  for (const [name, sql] of Object.entries(files)) {
    await writeFile(join(dir, name), sql)
  }
  return pathToFileURL(dir + '/')
}

async function tableNames (client: ReturnType<typeof createClient>) {
  const { rows } = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  return rows.map((row) => String(row.name))
}

describe('runMigrations', () => {
  test('applies the real migrations and records them', async () => {
    const client = createClient({ url: ':memory:' })

    const applied = await runMigrations(client)

    assert.ok(applied.includes('001_create_jobs.sql'))
    assert.ok((await tableNames(client)).includes('jobs'))
    const { rows } = await client.execute('SELECT version FROM schema_migrations ORDER BY version')
    assert.deepEqual(rows.map((row) => row.version), applied)
  })

  test('013 makes stored internships agree on level and contract', async () => {
    const client = createClient({ url: ':memory:' })
    const realDir = new URL('../src/db/migrations/', import.meta.url)
    const before = (await readdir(realDir)).filter((file) => /^0(0\d|1[0-2])_.*\.sql$/.test(file))
    const files: Record<string, string> = {}
    for (const file of before) files[file] = await readFile(new URL(file, realDir), 'utf8')
    await runMigrations(client, await migrationsDir(files))

    const jobs = [['job-a', 'junior', 'internship'], ['job-b', 'intern', 'full-time'], ['job-c', 'junior', 'full-time']]
    for (const [id, level, employmentType] of jobs) {
      await client.execute({
        sql: "INSERT INTO jobs (id, title, company, location, workplace, level, employment_type, description_text) VALUES (?, 'Engineer', 'Acme', 'Remote', 'remote', ?, ?, 'A job')",
        args: [id, level, employmentType]
      })
    }

    assert.deepEqual(await runMigrations(client, realDir), ['013_internship_level.sql', '014_profile_lists.sql', '015_job_alerts.sql', '016_agent.sql', '017_resumes.sql', '018_resume_facts.sql', '019_job_requirements.sql', '020_agent_user_data.sql', '021_digests.sql', '022_resume_structures.sql', '023_profile_other_skills.sql', '024_email_verification.sql', '025_email_key.sql', '026_agent_model_calls.sql', '027_embeddings.sql', '028_agent_feedback.sql', '029_compact_job_vectors.sql', '030_profile_work_authorization.sql', '031_pasted_postings_and_job_tagging.sql', '032_salary_read_from_description.sql', '033_listed_jobs_index.sql'])
    const { rows } = await client.execute('SELECT id, level, employment_type FROM jobs ORDER BY id')
    assert.deepEqual(rows.map((row) => [row.id, row.level, row.employment_type]), [
      ['job-a', 'intern', 'internship'],
      ['job-b', 'intern', 'internship'],
      ['job-c', 'junior', 'full-time']
    ])
  })

  test('014 turns each saved desired level and workplace into a list of one', async () => {
    const client = createClient({ url: ':memory:' })
    const realDir = new URL('../src/db/migrations/', import.meta.url)
    const before = (await readdir(realDir)).filter((file) => /^0(0\d|1[0-3])_.*\.sql$/.test(file))
    const files: Record<string, string> = {}
    for (const file of before) files[file] = await readFile(new URL(file, realDir), 'utf8')
    await runMigrations(client, await migrationsDir(files))

    await client.executeMultiple(`
      INSERT INTO users (id, email, password_hash, name) VALUES (1, 'a@example.com', 'x', 'Ana'), (2, 'b@example.com', 'x', 'Ben');
      INSERT INTO profiles (user_id, desired_level, desired_workplace) VALUES (1, 'junior', 'remote'), (2, NULL, NULL);
    `)

    assert.deepEqual(await runMigrations(client, realDir), ['014_profile_lists.sql', '015_job_alerts.sql', '016_agent.sql', '017_resumes.sql', '018_resume_facts.sql', '019_job_requirements.sql', '020_agent_user_data.sql', '021_digests.sql', '022_resume_structures.sql', '023_profile_other_skills.sql', '024_email_verification.sql', '025_email_key.sql', '026_agent_model_calls.sql', '027_embeddings.sql', '028_agent_feedback.sql', '029_compact_job_vectors.sql', '030_profile_work_authorization.sql', '031_pasted_postings_and_job_tagging.sql', '032_salary_read_from_description.sql', '033_listed_jobs_index.sql'])
    const { rows } = await client.execute('SELECT * FROM profiles ORDER BY user_id')
    assert.deepEqual(rows.map((row) => [row.user_id, row.desired_levels, row.desired_workplaces]), [
      [1, '["junior"]', '["remote"]'],
      [2, '[]', '[]']
    ])
    assert.ok(!('desired_level' in rows[0]) && !('desired_workplace' in rows[0]))
  })

  test('015 dates every stored job as first seen when it was created', async () => {
    const client = createClient({ url: ':memory:' })
    const realDir = new URL('../src/db/migrations/', import.meta.url)
    const before = (await readdir(realDir)).filter((file) => /^0(0\d|1[0-4])_.*\.sql$/.test(file))
    const files: Record<string, string> = {}
    for (const file of before) files[file] = await readFile(new URL(file, realDir), 'utf8')
    await runMigrations(client, await migrationsDir(files))

    await client.execute({
      sql: "INSERT INTO jobs (id, title, company, location, workplace, level, employment_type, description_text, created_at) VALUES ('job-a', 'Engineer', 'Acme', 'Remote', 'remote', 'mid', 'full-time', 'A job', ?)",
      args: ['2026-11-01T10:00:00Z']
    })

    assert.deepEqual(await runMigrations(client, realDir), ['015_job_alerts.sql', '016_agent.sql', '017_resumes.sql', '018_resume_facts.sql', '019_job_requirements.sql', '020_agent_user_data.sql', '021_digests.sql', '022_resume_structures.sql', '023_profile_other_skills.sql', '024_email_verification.sql', '025_email_key.sql', '026_agent_model_calls.sql', '027_embeddings.sql', '028_agent_feedback.sql', '029_compact_job_vectors.sql', '030_profile_work_authorization.sql', '031_pasted_postings_and_job_tagging.sql', '032_salary_read_from_description.sql', '033_listed_jobs_index.sql'])
    const { rows } = await client.execute('SELECT first_seen_at FROM jobs')
    assert.equal(rows[0].first_seen_at, '2026-11-01T10:00:00Z')
    assert.ok((await tableNames(client)).includes('saved_searches'))
  })

  test('020 empties the old fit checks and keys pending saves by user, and can run twice', async () => {
    const client = createClient({ url: ':memory:' })
    const realDir = new URL('../src/db/migrations/', import.meta.url)
    const before = (await readdir(realDir)).filter((file) => /^0(0\d|1\d)_.*\.sql$/.test(file))
    const files: Record<string, string> = {}
    for (const file of before) files[file] = await readFile(new URL(file, realDir), 'utf8')
    await runMigrations(client, await migrationsDir(files))

    await client.executeMultiple(`
      INSERT INTO agent_fit_checks (key, result, stored_at) VALUES ('k', '{"reasons":["Built React apps at Acme"]}', 1);
      INSERT INTO agent_pending_actions (id, session_key, application, summary, expires_at) VALUES ('a', 's', '{}', 'Save it', 1);
    `)

    assert.deepEqual(await runMigrations(client, realDir), ['020_agent_user_data.sql', '021_digests.sql', '022_resume_structures.sql', '023_profile_other_skills.sql', '024_email_verification.sql', '025_email_key.sql', '026_agent_model_calls.sql', '027_embeddings.sql', '028_agent_feedback.sql', '029_compact_job_vectors.sql', '030_profile_work_authorization.sql', '031_pasted_postings_and_job_tagging.sql', '032_salary_read_from_description.sql', '033_listed_jobs_index.sql'])
    const sql = await readFile(new URL('020_agent_user_data.sql', realDir), 'utf8')
    await client.executeMultiple(sql)

    // Both tables stay, so a rolled-back deploy still finds them
    const tables = await tableNames(client)
    assert.ok(tables.includes('agent_fit_checks') && tables.includes('agent_pending_actions'))
    assert.equal((await client.execute('SELECT COUNT(*) AS n FROM agent_fit_checks')).rows[0].n, 0)
    const { rows: columns } = await client.execute("SELECT name FROM pragma_table_info('agent_pending_actions')")
    assert.ok(columns.some((column) => column.name === 'user_id'))
    // An agent from before 020 saves without a user id
    await client.execute("INSERT INTO agent_pending_actions (id, session_key, application, summary, expires_at) VALUES ('b', 's', '{}', 'Save it', 1)")
  })

  test('002 gives jobs that already exist sensible source defaults', async () => {
    const client = createClient({ url: ':memory:' })
    const realDir = new URL('../src/db/migrations/', import.meta.url)
    const onlyFirst = await migrationsDir({
      '001_create_jobs.sql': await readFile(new URL('001_create_jobs.sql', realDir), 'utf8')
    })
    await runMigrations(client, onlyFirst)
    await client.execute(`
      INSERT INTO jobs (id, title, company, location, workplace, level, description, created_at)
      VALUES ('job-1', 'Engineer', 'Acme', 'Remote', 'remote', 'mid', 'A job created before 002', '2026-01-01T00:00:00Z')
    `)

    assert.deepEqual(await runMigrations(client), ['002_ingestion.sql', '003_dedupe_and_levels.sql', '004_companies.sql', '005_jobs_fts.sql', '006_api_usage.sql', '007_closes_at.sql', '008_users.sql', '009_saved_jobs.sql', '010_applications.sql', '011_profiles.sql', '012_job_summaries.sql', '013_internship_level.sql', '014_profile_lists.sql', '015_job_alerts.sql', '016_agent.sql', '017_resumes.sql', '018_resume_facts.sql', '019_job_requirements.sql', '020_agent_user_data.sql', '021_digests.sql', '022_resume_structures.sql', '023_profile_other_skills.sql', '024_email_verification.sql', '025_email_key.sql', '026_agent_model_calls.sql', '027_embeddings.sql', '028_agent_feedback.sql', '029_compact_job_vectors.sql', '030_profile_work_authorization.sql', '031_pasted_postings_and_job_tagging.sql', '032_salary_read_from_description.sql', '033_listed_jobs_index.sql'])

    const { rows: [job] } = await client.execute("SELECT * FROM jobs WHERE id = 'job-1'")
    assert.equal(job.source, 'seed')
    assert.equal(job.source_id, 'job-1')
    assert.equal(job.remote, 1)
    assert.equal(job.posted_at, '2026-01-01T00:00:00Z')
    assert.equal(job.description_text, 'A job created before 002')
    assert.ok((await tableNames(client)).includes('ingestion_runs'))
    await assert.rejects(client.execute(`
      INSERT INTO jobs (id, source, source_id, title, company, location, workplace, level, description_text)
      VALUES ('job-2', 'seed', 'job-1', 'Engineer', 'Acme', 'Remote', 'remote', 'mid', 'Same source and source_id')
    `), /UNIQUE/)
  })

  test('003 rebuilds jobs with the intern and staff levels and keeps every row', async () => {
    const client = createClient({ url: ':memory:' })
    const realDir = new URL('../src/db/migrations/', import.meta.url)
    const upTo002 = await migrationsDir(Object.fromEntries(await Promise.all(
      ['001_create_jobs.sql', '002_ingestion.sql'].map(async (file) => [file, await readFile(new URL(file, realDir), 'utf8')])
    )))
    await runMigrations(client, upTo002)
    await client.execute(`
      INSERT INTO jobs (id, source, source_id, title, company, location, workplace, level, description_text, closed_at)
      VALUES ('job-1', 'lever', 'acme:1', 'Engineer', 'Acme', 'Austin, TX', 'onsite', 'lead', 'A job stored before 003', '2026-10-01T00:00:00Z')
    `)

    assert.deepEqual(await runMigrations(client), ['003_dedupe_and_levels.sql', '004_companies.sql', '005_jobs_fts.sql', '006_api_usage.sql', '007_closes_at.sql', '008_users.sql', '009_saved_jobs.sql', '010_applications.sql', '011_profiles.sql', '012_job_summaries.sql', '013_internship_level.sql', '014_profile_lists.sql', '015_job_alerts.sql', '016_agent.sql', '017_resumes.sql', '018_resume_facts.sql', '019_job_requirements.sql', '020_agent_user_data.sql', '021_digests.sql', '022_resume_structures.sql', '023_profile_other_skills.sql', '024_email_verification.sql', '025_email_key.sql', '026_agent_model_calls.sql', '027_embeddings.sql', '028_agent_feedback.sql', '029_compact_job_vectors.sql', '030_profile_work_authorization.sql', '031_pasted_postings_and_job_tagging.sql', '032_salary_read_from_description.sql', '033_listed_jobs_index.sql'])

    const { rows: [job] } = await client.execute("SELECT * FROM jobs WHERE id = 'job-1'")
    assert.deepEqual(
      [job.source, job.source_id, job.level, job.closed_at, job.fingerprint, job.duplicate_of],
      ['lever', 'acme:1', 'lead', '2026-10-01T00:00:00Z', null, null]
    )
    for (const level of ['intern', 'staff']) {
      await client.execute({
        sql: "INSERT INTO jobs (id, title, company, location, workplace, level, description_text) VALUES (?, 'Engineer', 'Acme', 'Remote', 'remote', ?, 'A new level')",
        args: [`job-${level}`, level]
      })
    }
    await assert.rejects(client.execute(`
      INSERT INTO jobs (id, title, company, location, workplace, level, description_text)
      VALUES ('job-x', 'Engineer', 'Acme', 'Remote', 'remote', 'principal', 'Not a level')
    `), /CHECK/)
    await assert.rejects(client.execute(`
      INSERT INTO jobs (id, source, source_id, title, company, location, workplace, level, description_text)
      VALUES ('job-y', 'lever', 'acme:1', 'Engineer', 'Acme', 'Remote', 'remote', 'mid', 'The unique index survived')
    `), /UNIQUE/)
    assert.ok((await tableNames(client)).includes('job_sources'))
    const { rows: [run] } = await client.execute("INSERT INTO ingestion_runs (source, started_at) VALUES ('lever', '2026-10-30T00:00:00Z') RETURNING closed")
    assert.equal(run.closed, 0)
  })

  test('is idempotent: a second run applies nothing', async () => {
    const client = createClient({ url: ':memory:' })

    await runMigrations(client)

    assert.deepEqual(await runMigrations(client), [])
  })

  test('applies files in numeric order and skips files that are not migrations', async () => {
    const client = createClient({ url: ':memory:' })
    const dir = await migrationsDir({
      '002_add_b.sql': 'ALTER TABLE a ADD COLUMN b TEXT; -- needs 001 first',
      '001_create_a.sql': 'CREATE TABLE a (id INTEGER PRIMARY KEY)',
      'README.md': 'not a migration'
    })

    assert.deepEqual(await runMigrations(client, dir), ['001_create_a.sql', '002_add_b.sql'])
  })

  test('succeeds when another instance applied the migration first', async () => {
    const client = createClient({ url: ':memory:' })
    // Not idempotent on purpose: running it twice fails with "table a already exists"
    const dir = await migrationsDir({ '001_create_a.sql': 'CREATE TABLE a (id INTEGER PRIMARY KEY);' })
    await runMigrations(client, dir)

    // Same database, but the list of applied versions was read before the other instance
    // committed: this instance still believes 001 is pending
    const lateInstance = new Proxy(client, {
      get (target, property, receiver) {
        if (property === 'execute') {
          return (statement: Parameters<typeof client.execute>[0]) =>
            statement === 'SELECT version FROM schema_migrations'
              ? Promise.resolve({ rows: [] })
              : target.execute(statement)
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })

    assert.deepEqual(await runMigrations(lateInstance, dir), [])
    const { rows } = await client.execute('SELECT version FROM schema_migrations')
    assert.deepEqual(rows.map((row) => row.version), ['001_create_a.sql'])
  })

  test('rolls back a failing migration and stops there', async () => {
    const client = createClient({ url: ':memory:' })
    const dir = await migrationsDir({
      '001_create_a.sql': 'CREATE TABLE a (id INTEGER PRIMARY KEY);',
      '002_broken.sql': 'CREATE TABLE b (id INTEGER PRIMARY KEY); THIS IS NOT SQL;',
      '003_create_c.sql': 'CREATE TABLE c (id INTEGER PRIMARY KEY);'
    })

    await assert.rejects(runMigrations(client, dir), /Migration 002_broken.sql failed/)

    const tables = await tableNames(client)
    assert.ok(tables.includes('a'))
    assert.ok(!tables.includes('b'), 'the half-applied migration was rolled back')
    assert.ok(!tables.includes('c'), 'later migrations did not run')
    const { rows } = await client.execute('SELECT version FROM schema_migrations')
    assert.deepEqual(rows.map((row) => row.version), ['001_create_a.sql'])
  })
})
