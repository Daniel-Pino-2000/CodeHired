import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, describe, test } from 'node:test'
import request from 'supertest'
import { fingerprint, fingerprintCompany, fingerprintTitle, MIN_STATES_FOR_REMOTE, SOURCE_PRIORITY } from '../src/ingest/dedupe.js'
import { runIngestion, type Logger } from '../src/ingest/runner.js'
import { normalizeFixtureJob, type FixtureJob } from '../src/ingest/sources/fixture.js'
import type { Source } from '../src/ingest/types.js'
import { db } from '../src/db/database.js'
import { createShortWriter } from '../src/db/short-writes.js'
import { JobModel } from '../src/models/job.js'
import type { Job, Paginated } from '../src/types.js'
import { createTestApp } from './helpers.js'

// One server for the whole file, closed with the database when its tests end (#274), instead of
// the server supertest opens and closes around each request
const server = (await createTestApp()).listen(0, '127.0.0.1')
await once(server, 'listening')
const app = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  db.close()
})

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} }

function posting (overrides: Partial<FixtureJob> & Pick<FixtureJob, 'id' | 'company'>): FixtureJob {
  return {
    title: 'Senior Backend Engineer',
    url: `https://jobs.example.com/${overrides.id}`,
    location: { city: 'Austin', state: 'TX', country: 'US' },
    description_html: '<p>Build the payments platform in Go and PostgreSQL.</p>',
    ...overrides
  }
}

function source (id: string, priority: number, jobs: FixtureJob[], extra: Partial<Source<FixtureJob>> = {}): Source<FixtureJob> {
  return {
    id,
    name: id,
    attribution: { label: id, url: 'https://example.com' },
    priority,
    ...extra,
    async * fetchJobs () { yield * jobs },
    normalize: normalizeFixtureJob
  }
}

async function listed (text: string) {
  const res = await request(app).get('/jobs').query({ text, limit: 50 })
  return (res.body as Paginated<Job>).data
}

async function rowBySource (sourceName: string, sourceId: string) {
  const { rows: [row] } = await db.execute({ sql: 'SELECT * FROM jobs WHERE source = ? AND source_id = ?', args: [sourceName, sourceId] })
  return row
}

describe('fingerprint', () => {
  test('ignores legal suffixes, punctuation and case in the company', () => {
    assert.equal(fingerprintCompany('Acme, Inc.'), 'acme')
    assert.equal(fingerprintCompany('ACME Corp'), 'acme')
    assert.equal(fingerprintCompany('Procter & Gamble Co.'), 'procter and gamble')
  })

  test('expands abbreviations and drops workplace words in the title', () => {
    assert.equal(fingerprintTitle('Sr. Software Eng. II (Remote)'), 'senior software engineer 2')
    assert.equal(fingerprintTitle('Senior Software Engineer II'), 'senior software engineer 2')
    assert.equal(fingerprintTitle('Jr Dev - US'), 'junior developer')
  })

  test('treats spellings of the same city as one place, and every remote job as "remote"', () => {
    const job = { company: 'Acme', title: 'Engineer', state: 'NY', remote: false, location: 'New York, NY' }
    assert.equal(fingerprint({ ...job, city: 'NYC' }), fingerprint({ ...job, city: 'New York City' }))
    assert.equal(fingerprint({ ...job, city: 'New York' }), 'acme|engineer|new york ny')
    assert.equal(fingerprint({ ...job, city: null, state: null, remote: true, location: 'Remote (US)' }), 'acme|engineer|remote')
    assert.notEqual(fingerprint({ ...job, city: 'Austin', state: 'TX' }), fingerprint({ ...job, city: 'Dallas', state: 'TX' }))
    // Where an aggregator filed a remote job says nothing (#266)
    assert.equal(fingerprint({ ...job, city: 'Pierre', state: 'SD', remote: true, location: 'Remote (US)' }), 'acme|engineer|remote')
  })
})

describe('the same job from two sources', () => {
  test('appears once in GET /jobs, from the source with the higher priority, and job_sources lists both', async () => {
    const aggregator = source('dedupe-aggregator', SOURCE_PRIORITY.adzuna, [
      posting({ id: 'agg-1', company: 'Dedupe Widgets Inc.', title: 'Sr. Backend Engineer' })
    ])
    const board = source('dedupe-board', SOURCE_PRIORITY.companyAts, [
      posting({ id: 'board-1', company: 'Dedupe Widgets', title: 'Senior Backend Engineer' })
    ])

    // The aggregator runs first, so its copy is older: priority still wins
    await runIngestion([aggregator, board], { logger: silent })

    const jobs = await listed('Dedupe Widgets')
    const canonical = await rowBySource('dedupe-board', 'board-1')
    const copy = await rowBySource('dedupe-aggregator', 'agg-1')
    assert.deepEqual(jobs.map((job) => job.id), [canonical.id])
    assert.equal(copy.duplicate_of, canonical.id)
    assert.equal(canonical.duplicate_of, null)
    assert.equal(canonical.fingerprint, copy.fingerprint)

    const detail = await request(app).get(`/jobs/${canonical.id}`)
    assert.equal(detail.body.source.url, 'https://jobs.example.com/board-1')
    assert.deepEqual(detail.body.alsoPostedOn, [
      { id: 'dedupe-aggregator', name: 'dedupe-aggregator', publisher: null, url: 'https://jobs.example.com/agg-1', credit: null }
    ])
  })

  test('the copy is listed again when the canonical job closes', async () => {
    const aggregator = source('handover-aggregator', SOURCE_PRIORITY.jsearch, [posting({ id: 'agg-2', company: 'Handover Labs' })])
    const board = source('handover-board', SOURCE_PRIORITY.companyAts, [posting({ id: 'board-2', company: 'Handover Labs' })])
    await runIngestion([aggregator, board], { logger: silent })
    assert.equal((await listed('Handover Labs')).length, 1)

    // Closed yesterday: a run deletes jobs closed long ago
    await db.execute({ sql: "UPDATE jobs SET closed_at = ? WHERE source = 'handover-board'", args: [new Date(Date.now() - 86_400_000).toISOString()] })
    await runIngestion([], { logger: silent })

    const copy = await rowBySource('handover-aggregator', 'agg-2')
    assert.deepEqual((await listed('Handover Labs')).map((job) => job.id), [copy.id])
    assert.equal(copy.duplicate_of, null)
  })

  test('a run that changes nothing rewrites nothing, and job_sources follows what did change (#354)', async () => {
    const wanted = `SELECT COALESCE(duplicate_of, id) AS job_id, source, source_id, source_url, publisher
      FROM jobs WHERE closed_at IS NULL AND source_id IS NOT NULL ORDER BY source, source_id`
    const stored = 'SELECT job_id, source, source_id, source_url, publisher FROM job_sources ORDER BY source, source_id'
    const same = async () => assert.deepEqual((await db.execute(stored)).rows.map((row) => ({ ...row })), (await db.execute(wanted)).rows.map((row) => ({ ...row })))

    const board = source('diff-board', SOURCE_PRIORITY.companyAts, [
      posting({ id: 'diff-1', company: 'Diff Labs' }), posting({ id: 'diff-2', company: 'Diff Labs', title: 'Data Engineer' })
    ])
    const aggregator = source('diff-aggregator', SOURCE_PRIORITY.adzuna, [posting({ id: 'diff-3', company: 'Diff Labs' })])
    await runIngestion([board, aggregator], { logger: silent })
    await same()

    let statements = 0
    const writer = createShortWriter({ pauseMs: 0, write: async (batch) => { statements += batch.length; return await db.batch(batch, 'write') } })
    const priorities = new Map([['diff-board', SOURCE_PRIORITY.companyAts], ['diff-aggregator', SOURCE_PRIORITY.adzuna]])
    // Once with only these priorities, so the sources of the other tests settle; then again
    await JobModel.rebuildDuplicates(priorities, SOURCE_PRIORITY.unknown, [], writer)
    statements = 0
    await JobModel.rebuildDuplicates(priorities, SOURCE_PRIORITY.unknown, [], writer)
    assert.equal(statements, 0)

    // The canonical job closes, a link moves and a job disappears
    await db.execute({ sql: "UPDATE jobs SET closed_at = ? WHERE source_id = 'diff-1'", args: [new Date().toISOString()] })
    await db.execute("UPDATE jobs SET source_url = 'https://jobs.example.com/moved' WHERE source_id = 'diff-3'")
    await db.execute("DELETE FROM jobs WHERE source_id = 'diff-2'")
    await JobModel.rebuildDuplicates(priorities, SOURCE_PRIORITY.unknown, [], writer)
    await same()
    assert.equal((await rowBySource('diff-aggregator', 'diff-3')).duplicate_of, null)
    assert.ok(statements <= 5, `${statements} statements for four changed rows`)
  })

  test('two postings with the same title on one board both stay listed', async () => {
    await runIngestion([source('twin-board', SOURCE_PRIORITY.companyAts, [
      posting({ id: 'twin-1', company: 'Twin Openings' }),
      posting({ id: 'twin-2', company: 'Twin Openings' })
    ])], { logger: silent })

    assert.equal((await listed('Twin Openings')).length, 2)
  })

  test('a dry run does not touch duplicates', async () => {
    const before = await JobModel.stats()
    await runIngestion([source('dry-copy', SOURCE_PRIORITY.adzuna, [posting({ id: 'dry-1', company: 'Twin Openings' })])], { logger: silent, dryRun: true })
    assert.deepEqual(await JobModel.stats(), before)
  })
})

test('stats counts listed, duplicate and closed jobs, and the database size', async () => {
  const stats = await JobModel.stats()
  assert.ok(stats.listed > 0)
  assert.ok(stats.duplicates >= 1)
  assert.ok(stats.closed >= 1)
  assert.equal(stats.total, stats.listed + stats.duplicates + stats.closed)
  assert.ok(stats.bytes === null || stats.bytes > 0)
})

test('stats per source: listed, hidden as duplicates and inserted in the last 24 hours', async () => {
  const now = new Date()
  const aggregator = source('metrics-aggregator', SOURCE_PRIORITY.adzuna, [
    posting({ id: 'm-agg-1', company: 'Metrics Co' }),
    posting({ id: 'm-agg-2', company: 'Metrics Only Here' })
  ])
  const board = source('metrics-board', SOURCE_PRIORITY.companyAts, [posting({ id: 'm-board-1', company: 'Metrics Co' })])
  await runIngestion([aggregator, board], { logger: silent, now })

  const stats = await JobModel.stats({ now })
  const bySource = new Map(stats.sources.map((s) => [s.source, s]))
  assert.deepEqual(bySource.get('metrics-board'), { source: 'metrics-board', listed: 1, duplicates: 0, newToday: 1 })
  assert.deepEqual(bySource.get('metrics-aggregator'), { source: 'metrics-aggregator', listed: 1, duplicates: 1, newToday: 2 })
  assert.equal(stats.sources.reduce((sum, s) => sum + s.listed, 0), stats.listed, 'the per-source counts add up to the totals')
  assert.equal(stats.sources.reduce((sum, s) => sum + s.duplicates, 0), stats.duplicates)
  const listed = stats.sources.map((s) => s.listed)
  assert.deepEqual(listed, [...listed].sort((a, b) => b - a), 'most listed first')

  // A day later the runs no longer count as new, but the jobs are still listed
  const later = await JobModel.stats({ now: new Date(now.getTime() + 25 * 3600_000) })
  assert.deepEqual(later.sources.find((s) => s.source === 'metrics-board'), { source: 'metrics-board', listed: 1, duplicates: 0, newToday: 0 })
})

// One opening that an aggregator lists once per state, each copy with its own id and city (#266)
describe('one job listed once per place by an aggregator', () => {
  const STATES: Array<[string, string]> = [
    ['Pierre', 'SD'], ['Bismarck', 'ND'], ['Helena', 'MT'], ['Augusta', 'ME'], ['Concord', 'NH'],
    ['Providence', 'RI'], ['Dover', 'DE'], ['Cheyenne', 'WY'], ['Juneau', 'AK'], ['Montpelier', 'VT']
  ]
  const perPlace = { copiesRemoteJobsPerPlace: true }
  const copies = (prefix: string, company: string, count: number, remote = false) =>
    STATES.slice(0, count).map(([city, state], index) => posting({
      id: `${prefix}-${index}`,
      company,
      title: 'Workflow Platform Product Manager / Business Systems Analyst',
      location: { city, state, country: 'US', remote }
    }))

  test('copies spread over many states are one remote job', async () => {
    assert.ok(STATES.length >= MIN_STATES_FOR_REMOTE)
    const aggregator = source('spread-aggregator', SOURCE_PRIORITY.adzuna, copies('spread', 'Spread Staffing', STATES.length), perPlace)
    await runIngestion([aggregator], { logger: silent })
    // A later run that sees the same copies only touches them, and they stay folded
    await runIngestion([aggregator], { logger: silent })

    const jobs = await listed('Spread Staffing')
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].workplace, 'remote')
    assert.equal(jobs[0].location, 'Remote (US)')
    const { rows } = await db.execute("SELECT duplicate_of FROM jobs WHERE source = 'spread-aggregator'")
    assert.equal(rows.filter((row) => row.duplicate_of === jobs[0].id).length, STATES.length - 1)
  })

  test('copies of a remote job are one opening, however few states they span', async () => {
    await runIngestion([source('remote-aggregator', SOURCE_PRIORITY.adzuna, copies('remote', 'Remote Copies Group', 3, true), perPlace)], { logger: silent })
    assert.equal((await listed('Remote Copies Group')).length, 1)
  })

  test('copies in a few states stay on-site and listed', async () => {
    await runIngestion([source('few-aggregator', SOURCE_PRIORITY.adzuna, copies('few', 'Few Places Staffing', 3), perPlace)], { logger: silent })
    const jobs = await listed('Few Places Staffing')
    assert.equal(jobs.length, 3)
    assert.ok(jobs.every((job) => job.workplace === 'onsite'))
  })

  test('a company board that posts one title in many states keeps every posting', async () => {
    await runIngestion([source('spread-board', SOURCE_PRIORITY.companyAts, copies('board', 'Many Offices Corp', STATES.length))], { logger: silent })
    const jobs = await listed('Many Offices Corp')
    assert.equal(jobs.length, STATES.length)
    assert.ok(jobs.every((job) => job.workplace === 'onsite'))
  })
})
