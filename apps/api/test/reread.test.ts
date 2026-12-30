import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { createShortWriter } from '../src/db/short-writes.js'
import { READING_RULES, rereadJobs } from '../src/ingest/reread.js'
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
    assert.deepEqual(await rereadJobs(), { checked: 0, retagged: 0, salaries: 0, finished: true })
    assert.deepEqual(await tags('ServiceNow Developer 0'), [])
  })

  test('stops when its time is up and the next run goes on from there', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    for (const { title } of JOBS) await forget(title)
    const options = { rules: 'new', pageSize: 3, maxMs: 0 }

    assert.deepEqual(await rereadJobs(options), { checked: 3, retagged: 3, salaries: 0, finished: false })
    assert.deepEqual(await rereadJobs(options), { checked: 3, retagged: 3, salaries: 0, finished: false })
    assert.deepEqual(await rereadJobs({ ...options, maxMs: 60_000 }), { checked: 1, retagged: 1, salaries: 0, finished: true })
    assert.deepEqual(await rereadJobs(options), { checked: 0, retagged: 0, salaries: 0, finished: true })
    for (const { title } of JOBS) assert.deepEqual(await tags(title), ['servicenow'])
  })

  test('rules that change halfway start from the first job', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await rereadJobs({ rules: 'new', pageSize: 3, maxMs: 0 })
    assert.equal((await rereadJobs({ rules: 'newer' })).checked, JOBS.length)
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
    await assert.rejects(rereadJobs({ rules: 'new', writer: failing }), /locked/)
    assert.equal((await rereadJobs({ rules: 'new' })).finished, true)
    for (const { title } of JOBS) assert.deepEqual(await tags(title), ['servicenow'])
  })

  test("only adds: the source's own tags stay first, up to the most a job may have", async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await forget('ServiceNow Developer 0', ['some-source-tag'])
    const full = Array.from({ length: MAX_TECHNOLOGIES }, (_, index) => `tag-${index}`)
    await forget('ServiceNow Developer 1', full)

    await rereadJobs({ rules: 'new', tag: tagTechnologies })

    assert.deepEqual(await tags('ServiceNow Developer 0'), ['some-source-tag', 'servicenow'])
    assert.deepEqual(await tags('ServiceNow Developer 1'), full)
  })

  test('leaves closed jobs alone', async () => {
    await runIngestion([source(JOBS)], { logger: silent })
    await forget('ServiceNow Developer 0')
    await db.execute("UPDATE jobs SET closed_at = '2026-12-01T00:00:00Z' WHERE title = 'ServiceNow Developer 0'")
    assert.equal((await rereadJobs({ rules: 'new' })).checked, JOBS.length - 1)
    assert.deepEqual(await tags('ServiceNow Developer 0'), [])
  })
})

describe('the salary a description states (#360)', () => {
  const STATED = 'Join a growing team. The base salary range for this role is $120,000 - $150,000. Bonus on top.'
  type Stated = { id: string, title: string, description?: string, salaryMin?: number, salaryMax?: number, employmentType?: string }
  const stating = (jobs: Stated[], id = 'stating', snippetOnly = false): Source => ({
    ...source([]),
    id,
    snippetOnly,
    async * fetchJobs () { yield * jobs },
    normalize: (raw: unknown) => ({ ...(source([]).normalize(raw as never) as object), ...(raw as object) })
  } as unknown as Source)
  const salaryOf = async (title: string) => {
    const { rows } = await db.execute({ sql: 'SELECT salary_min, salary_max, salary_read_as FROM jobs WHERE title = ?', args: [title] })
    return [rows[0].salary_min, rows[0].salary_max, rows[0].salary_read_as]
  }
  const importJobs = (jobs: Stated[]) => runIngestion([stating(jobs)], { logger: silent })
  const olderRules = () => db.execute("UPDATE job_tagging SET rules = 'older'")

  beforeEach(async () => {
    await db.execute('DELETE FROM jobs')
    await db.execute('DELETE FROM job_tagging')
  })

  test("an import reads it, only when the source gives none", async () => {
    await importJobs([
      { id: 'a', title: 'Reads the text', description: STATED },
      { id: 'b', title: 'Source knows', description: STATED, salaryMin: 100000, salaryMax: 110000 },
      { id: 'c', title: 'Source knows one end', description: STATED, salaryMax: 110000 },
      { id: 'd', title: 'Paid by the hour', description: 'A contract with our client. Pay: $45 - $60 per hour.' }
    ])
    assert.deepEqual(await salaryOf('Reads the text'), [120000, 150000, 'year'])
    assert.deepEqual(await salaryOf('Source knows'), [100000, 110000, null])
    assert.deepEqual(await salaryOf('Source knows one end'), [null, 110000, null])
    assert.deepEqual(await salaryOf('Paid by the hour'), [93600, 124800, 'hour'])

    const listed = await JobModel.getAll({ minSalary: 140000, limit: 20, offset: 0 })
    assert.deepEqual(listed.data.map(({ title, salaryReadAs }) => [title, salaryReadAs]), [['Reads the text', 'year']])
  })

  test('it does not count as a change: the next import only touches the job', async () => {
    const jobs = [{ id: 'a', title: 'Reads the text', description: STATED, postedAt: '2026-12-20T00:00:00Z' }]
    const now = new Date('2026-12-28T00:00:00Z')
    await runIngestion([stating(jobs)], { logger: silent, now })
    const [again] = await runIngestion([stating(jobs)], { logger: silent, now })
    assert.deepEqual([again.unchanged, again.updated], [1, 0])
    assert.deepEqual(await salaryOf('Reads the text'), [120000, 150000, 'year'])
  })

  test('a salary the source gives later replaces it, and a changed description is read again', async () => {
    await importJobs([{ id: 'a', title: 'Reads the text', description: STATED }])
    await importJobs([{ id: 'a', title: 'Reads the text', description: STATED, salaryMin: 130000, salaryMax: 160000 }])
    assert.deepEqual(await salaryOf('Reads the text'), [130000, 160000, null])
    await importJobs([{ id: 'a', title: 'Reads the text', description: 'Join a growing team. Pay is competitive.' }])
    assert.deepEqual(await salaryOf('Reads the text'), [null, null, null])
  })

  test('new rules fill in, correct and remove what was read, never what a source gave', async () => {
    await importJobs([
      { id: 'a', title: 'Never read', description: STATED },
      { id: 'b', title: 'Read wrong', description: STATED },
      { id: 'c', title: 'Not a salary', description: 'Join a growing team. We raised a lot of money.' },
      { id: 'd', title: 'Source knows', description: STATED, salaryMin: 100000, salaryMax: 110000 },
      { id: 'e', title: 'Right already', description: STATED }
    ])
    await db.execute("UPDATE jobs SET salary_min = NULL, salary_max = NULL, salary_read_as = NULL WHERE title = 'Never read'")
    await db.execute("UPDATE jobs SET salary_min = 1, salary_max = 2, salary_read_as = 'hour' WHERE title IN ('Read wrong', 'Not a salary')")
    await olderRules()

    assert.deepEqual(await rereadJobs(), { checked: 5, retagged: 0, salaries: 3, finished: true })
    assert.deepEqual(await salaryOf('Never read'), [120000, 150000, 'year'])
    assert.deepEqual(await salaryOf('Read wrong'), [120000, 150000, 'year'])
    assert.deepEqual(await salaryOf('Not a salary'), [null, null, null])
    assert.deepEqual(await salaryOf('Source knows'), [100000, 110000, null])
    assert.deepEqual(await rereadJobs(), { checked: 0, retagged: 0, salaries: 0, finished: true })
  })

  test('a pass that finished with the tagging rules alone (#359) starts again', async () => {
    await importJobs([{ id: 'a', title: 'Never read', description: STATED }])
    await db.execute({ sql: 'UPDATE job_tagging SET rules = ?', args: [READING_RULES.split(' ')[0]] })
    assert.equal((await rereadJobs()).checked, 1)
  })

  test('a source that shortens its texts: nothing at the cut', async () => {
    const cut = 'Join a growing team. The base salary range for this role is $120,000 - $150'
    await runIngestion([stating([{ id: 'a', title: 'Cut short', description: `${cut},000` }], 'adzuna')], { logger: silent })
    assert.deepEqual(await salaryOf('Cut short'), [null, null, null])
  })
})
