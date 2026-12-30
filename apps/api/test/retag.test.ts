import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { createShortWriter } from '../src/db/short-writes.js'
import { retagJobs } from '../src/ingest/retag.js'
import { runIngestion } from '../src/ingest/runner.js'
import { MAX_TECHNOLOGIES, tagTechnologies } from '../src/ingest/technologies.js'
import type { Source } from '../src/ingest/types.js'
import { JobModel } from '../src/models/job.js'

await runMigrations()

const silent = { info: () => {}, warn: () => {}, error: () => {} }

// A source that shows each posting once, like Adzuna: a later run lists other jobs
const source = (jobs: Array<{ id: string, title: string }>): Source => ({
  id: 'once',
  attribution: { label: 'Once', url: 'https://jobs.example.com' },
  seesOnlyRecentJobs: true,
  async * fetchJobs () { yield * jobs },
  normalize: (raw: unknown) => {
    const { id, title } = raw as { id: string, title: string }
    return {
      sourceId: id, sourceUrl: `https://jobs.example.com/${id}`, publisher: null, title, company: `Acme ${id}`,
      location: 'Denver, CO', city: 'Denver', state: 'CO', country: 'US', remote: false, workplace: 'onsite', level: 'mid',
      description: 'Join a growing team and help our customers.', postedAt: new Date().toISOString()
    }
  }
} as unknown as Source)

const tags = async (title: string) => {
  const { rows } = await db.execute({ sql: 'SELECT technologies FROM jobs WHERE title = ?', args: [title] })
  return JSON.parse(String(rows[0].technologies)) as string[]
}
// As if the job had been imported before the dictionary knew its words
const forget = (title: string, technologies: string[] = []) =>
  db.execute({ sql: 'UPDATE jobs SET technologies = ? WHERE title = ?', args: [JSON.stringify(technologies), title] })

const JOBS = Array.from({ length: 7 }, (_, index) => ({ id: String(index), title: `ServiceNow Developer ${index}` }))

describe('tagging stored jobs again (#359)', () => {
  beforeEach(async () => {
    await db.execute('DELETE FROM jobs')
    await db.execute('DELETE FROM job_tagging')
  })

  test('an import tags the jobs its source no longer shows', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    assert.deepEqual(await tags('ServiceNow Developer 0'), ['servicenow'])
    await forget('ServiceNow Developer 0')
    // The dictionary changed since the last pass
    await db.execute("UPDATE job_tagging SET rules = 'older'")

    await runIngestion([source([{ id: 'new', title: 'SAP Consultant' }])], { logger: silent })

    assert.deepEqual(await tags('ServiceNow Developer 0'), ['servicenow'])
    // The filter and the search find it
    const found = await JobModel.getAll({ technology: ['servicenow'], limit: 20, offset: 0 })
    assert.equal(found.total, JOBS.length)
    const { rows } = await db.execute("SELECT COUNT(*) AS n FROM jobs_fts WHERE jobs_fts MATCH 'technologies:servicenow'")
    assert.equal(Number(rows[0].n), JOBS.length)
  })

  test('with the same rules it reads no job', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await forget('ServiceNow Developer 0')
    assert.deepEqual(await retagJobs(), { checked: 0, retagged: 0, finished: true })
    assert.deepEqual(await tags('ServiceNow Developer 0'), [])
  })

  test('stops when its time is up and the next run goes on from there', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    for (const { title } of JOBS) await forget(title)
    const options = { rules: 'new', pageSize: 3, maxMs: 0 }

    assert.deepEqual(await retagJobs(options), { checked: 3, retagged: 3, finished: false })
    assert.deepEqual(await retagJobs(options), { checked: 3, retagged: 3, finished: false })
    assert.deepEqual(await retagJobs({ ...options, maxMs: 60_000 }), { checked: 1, retagged: 1, finished: true })
    assert.deepEqual(await retagJobs(options), { checked: 0, retagged: 0, finished: true })
    for (const { title } of JOBS) assert.deepEqual(await tags(title), ['servicenow'])
  })

  test('rules that change halfway start from the first job', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await retagJobs({ rules: 'new', pageSize: 3, maxMs: 0 })
    assert.equal((await retagJobs({ rules: 'newer' })).checked, JOBS.length)
  })

  test('a failure halfway loses nothing: the next run finishes', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    for (const { title } of JOBS) await forget(title)
    let writes = 0
    const failing = createShortWriter({
      startSize: 2,
      pauseMs: 0,
      write: async (statements) => {
        if (++writes === 2) throw new Error('database is locked')
        return db.batch(statements, 'write')
      }
    })
    await assert.rejects(retagJobs({ rules: 'new', writer: failing }), /locked/)
    assert.equal((await retagJobs({ rules: 'new' })).finished, true)
    for (const { title } of JOBS) assert.deepEqual(await tags(title), ['servicenow'])
  })

  test("only adds: the source's own tags stay first, up to the most a job may have", async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await forget('ServiceNow Developer 0', ['some-source-tag'])
    const full = Array.from({ length: MAX_TECHNOLOGIES }, (_, index) => `tag-${index}`)
    await forget('ServiceNow Developer 1', full)

    await retagJobs({ rules: 'new', tag: tagTechnologies })

    assert.deepEqual(await tags('ServiceNow Developer 0'), ['some-source-tag', 'servicenow'])
    assert.deepEqual(await tags('ServiceNow Developer 1'), full)
  })

  test('leaves closed jobs alone', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await forget('ServiceNow Developer 0')
    await db.execute("UPDATE jobs SET closed_at = '2026-12-01T00:00:00Z' WHERE title = 'ServiceNow Developer 0'")
    assert.equal((await retagJobs({ rules: 'new' })).checked, JOBS.length - 1)
    assert.deepEqual(await tags('ServiceNow Developer 0'), [])
  })
})
