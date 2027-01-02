import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { InStatement, InValue } from '@libsql/client'
import type { JobFilters } from '../src/types.js'

// #415: counting the listed jobs read the whole table, descriptions included, and took 13 to 17
// seconds on Turso when nothing was in memory. These tests look at how SQLite runs the queries, not
// at how long they take.

const { LISTED } = await import('../src/models/listed.js')
// A hosted database also leaves the seed out. Added before the models build their SQL from it.
LISTED.push("jobs.source <> 'seed'")
const { db } = await import('../src/db/database.js')
const { runMigrations } = await import('../src/db/migrations.js')
const { CompanyModel } = await import('../src/models/company.js')
const { FEW_MATCHES, JobModel, jobFilterClauses, jobsFrom } = await import('../src/models/job.js')
await runMigrations()

// The jobs of the text searches (#424): a word in half of them, and one in a few. Added before the
// first test, since SQLite refuses a transaction once an EXPLAIN was read.
const COMMON = 'xylophonic'
const RARE = 'theremin'
await db.batch([1, 2, 3].map((id) => ({
  sql: 'INSERT INTO companies (id, name, slug, name_key) VALUES (?, ?, ?, ?)',
  args: [id, `Acme ${id}`, `acme-${id}`, `acme ${id}`]
})), 'write')
const of = <T>(values: T[], index: number) => values[index % values.length]
await db.batch(Array.from({ length: 1400 }, (_, i) => ({
  sql: `INSERT INTO jobs (id, source, source_id, title, company, company_id, location, state, workplace, level, employment_type,
                          salary_min, salary_max, technologies, description_text, created_at, last_seen_at, first_seen_at,
                          closed_at, duplicate_of, closes_at)
        VALUES (@id, @source, @id, @title, @company, @companyId, 'Austin', @state, @workplace, @level, @type,
                @min, @max, @technologies, @text, @at, @at, @at, @closed, @copy, @closes)`,
  args: {
    // Not in the order of the rows
    id: `job-${(i * 611) % 1400}`,
    source: of(['adzuna', 'greenhouse', 'seed'], i),
    title: i % 14 === 0 ? `Engineer ${COMMON}` : 'Engineer',
    company: `Acme ${1 + i % 3}`,
    companyId: of([1, 2, 3, null], i),
    state: of(['TX', 'CA', null], Math.floor(i / 4)),
    workplace: of(['remote', 'hybrid', 'onsite'], Math.floor(i / 5)),
    level: of(['senior', 'mid'], Math.floor(i / 3)),
    type: of(['full-time', 'contract'], Math.floor(i / 7)),
    min: of([90_000, null, 120_000], Math.floor(i / 2)),
    max: of([null, null, 150_000, 110_000], Math.floor(i / 6)),
    technologies: of(['["react"]', '["node","aws"]', '[]'], Math.floor(i / 8)),
    text: `${'words '.repeat(i % 9)}${i % 2 === 0 ? `${COMMON} `.repeat(1 + i % 3) : ''}${i % 60 === 0 ? RARE : ''}`,
    // Many jobs share a date, so that the id decides
    at: of(['2026-12-01T00:00:00Z', '2026-12-30T00:00:00Z', '2026-12-30T00:00:00Z', '2026-12-31T00:00:00Z'], Math.floor(i / 10)),
    closed: i % 11 === 0 ? '2026-12-31T00:00:00Z' : null,
    copy: i % 13 === 0 ? 'another' : null,
    closes: of([null, '2020-01-01T00:00:00Z', '2999-01-01T00:00:00Z'], Math.floor(i / 17))
  }
})), 'write')

const INDEX = 'idx_jobs_listed'

interface Query { sql: string, args: InValue[] | Record<string, InValue> }

// The statements that `run` sends
async function sentBy (run: () => Promise<unknown>): Promise<Query[]> {
  const sent: Query[] = []
  const note = (statement: InStatement) => {
    sent.push(typeof statement === 'string' ? { sql: statement, args: [] } : { sql: statement.sql, args: statement.args ?? [] })
  }
  const { batch, execute } = db
  db.batch = (statements, mode) => {
    for (const statement of statements as InStatement[]) note(statement)
    return batch.call(db, statements, mode)
  }
  db.execute = (statement: InStatement) => {
    note(statement)
    return (execute as (statement: InStatement) => ReturnType<typeof db.execute>).call(db, statement)
  }
  try {
    await run()
  } finally {
    db.batch = batch
    db.execute = execute
  }
  return sent
}

async function plan ({ sql, args }: Query) {
  const { rows } = await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })
  return rows.map((row) => String(row.detail)).join('\n')
}

const rootPage = async (name: string) =>
  Number((await db.execute({ sql: 'SELECT rootpage FROM sqlite_schema WHERE name = ?', args: [name] })).rows[0].rootpage)

// The columns a statement takes from the rows of `jobs`, by SQLite's own program for it. A column of
// the index it walks is not among them: it is read there, and the row is never looked up.
async function columnsReadFromTable ({ sql, args }: Query): Promise<string[]> {
  const { rows } = await db.execute({ sql: `EXPLAIN ${sql}`, args })
  const jobs = await rootPage('jobs')
  const cursors = new Set(rows.filter((row) => row.opcode === 'OpenRead' && row.p2 === jobs).map((row) => row.p1))
  const columns = (await db.execute("SELECT name FROM pragma_table_info('jobs') ORDER BY cid")).rows.map((row) => String(row.name))
  const indexed = (await plan({ sql, args })).includes(INDEX)
    ? (await db.execute(`SELECT name FROM pragma_index_info('${INDEX}')`)).rows.map((row) => String(row.name))
    : []
  const read = rows.filter((row) => row.opcode === 'Column' && cursors.has(row.p1)).map((row) => columns[Number(row.p2)])
  return [...new Set(read)].filter((column) => !indexed.includes(column))
}

const FILTERS: Array<[string, Partial<JobFilters>]> = [
  ['no filter', {}],
  ['technology', { technology: ['react', 'node'] }],
  ['level', { level: ['senior'] }],
  ['workplace', { workplace: ['remote'] }],
  ['employment type', { employmentType: ['contract'] }],
  ['posted within', { postedWithin: '7d' }],
  ['state', { state: 'TX' }],
  ['minimum salary', { minSalary: 100_000 }],
  ['with a salary', { hasSalary: true }],
  ['several', { technology: ['react'], workplace: ['remote'], level: ['senior'], minSalary: 100_000 }]
]

describe('the index of the listed jobs (#415)', () => {
  for (const [name, filters] of FILTERS) {
    test(`GET /jobs, ${name}: the count reads the index only, the page walks it in order`, async () => {
      const [count, page] = await sentBy(() => JobModel.getAll({ ...filters, limit: 20, offset: 0 }))

      assert.match(await plan(count), new RegExp(`(SCAN|SEARCH) jobs USING (COVERING )?INDEX ${INDEX}`))
      assert.deepEqual(await columnsReadFromTable(count), [])
      assert.doesNotMatch(count.sql, /companies/)

      const pagePlan = await plan(page)
      assert.match(pagePlan, new RegExp(`(SCAN|SEARCH) jobs USING INDEX ${INDEX}`))
      // Nothing to sort: it stops at the last job of the page
      assert.doesNotMatch(pagePlan, /TEMP B-TREE/)
    })
  }

  test('the check sees a count that reads the table', async () => {
    const sql = `SELECT COUNT(*) FROM jobs WHERE ${LISTED.join(' AND ')} AND city = 'Austin'`
    assert.deepEqual(await columnsReadFromTable({ sql, args: [] }), ['city'])
  })

  test('the company filter still goes through the company, not through every listed job', async () => {
    const [count, page] = await sentBy(() => JobModel.getAll({ company: 'acme', limit: 20, offset: 0 }))
    for (const query of [count, page]) assert.match(await plan(query), /SEARCH jobs USING INDEX idx_jobs_company_id/)
  })

  test('GET /companies counts the open jobs in the index', async () => {
    const queries = await sentBy(() => CompanyModel.getAll({ limit: 20, offset: 0 }))
    assert.equal(queries.length, 2)
    for (const query of queries) {
      assert.match(await plan(query), new RegExp(`SCAN jobs USING (COVERING )?INDEX ${INDEX}`))
      assert.deepEqual(await columnsReadFromTable(query), [])
    }
  })

  test('an import that sees an open job again leaves the index alone', async () => {
    const indexRoot = await rootPage(INDEX)
    const writesIndex = async (closed: boolean) => {
      const { sql, args } = JobModel.touchStatement('adzuna', '1', '2027-01-01T00:00:00Z', 'acme|dev|tx', closed) as Query
      const { rows } = await db.execute({ sql: `EXPLAIN ${sql}`, args })
      return rows.some((row) => row.opcode === 'OpenWrite' && row.p2 === indexRoot)
    }
    assert.equal(await writesIndex(false), false)
    assert.equal(await writesIndex(true), true)
  })
})

// #424: the first search for a common word read the row of every match, twice, to count and to sort
// them: up to 13 seconds.
describe('a text search (#424)', () => {
  // Where the index of the listed jobs is walked: the columns taken from the rows it points to
  async function columnsReadFromWalkedRows ({ sql, args }: Query): Promise<string[]> {
    const { rows } = await db.execute({ sql: `EXPLAIN ${sql}`, args })
    const indexRoot = await rootPage(INDEX)
    const walks = new Set(rows.filter((row) => row.opcode === 'OpenRead' && row.p2 === indexRoot).map((row) => row.p1))
    const cursors = new Set(rows.filter((row) => row.opcode === 'DeferredSeek' && walks.has(row.p1)).map((row) => row.p3))
    const columns = (await db.execute("SELECT name FROM pragma_table_info('jobs') ORDER BY cid")).rows.map((row) => String(row.name))
    const indexed = (await db.execute(`SELECT name FROM pragma_index_info('${INDEX}')`)).rows.map((row) => String(row.name))
    const read = rows.filter((row) => row.opcode === 'Column' && cursors.has(row.p1)).map((row) => columns[Number(row.p2)])
    return [...new Set(read)].filter((column) => !indexed.includes(column))
  }

  const page = { limit: 20, offset: 0 }

  const SEARCHES: Array<[string, Partial<JobFilters>]> = [
    ...FILTERS,
    ['source', { source: 'adzuna' }],
    ['company', { company: 'acme-2' }],
    ['company, state, salary and technology', { company: 'acme-2', state: 'TX', minSalary: 100_000, technology: ['react', 'node'] }]
  ]

  for (const [name, filters] of SEARCHES) {
    test(`${name}: many matches are filtered and sorted in the index, without their rows`, async () => {
      for (const sort of ['relevance', 'newest', 'salary_desc'] as const) {
        const queries = await sentBy(() => JobModel.getAll({ ...filters, ...page, sort, text: COMMON }))
        queries.push(...await sentBy(() => JobModel.searchIds({ ...filters, ...page, sort, text: COMMON }, 300)))
        assert.equal(queries.length, 2)
        for (const query of queries) {
          // After the number of matches, which says whether to walk it at all
          assert.match(await plan(query), new RegExp(`SCAN size\\n(.*companies.*\\n)?(SCAN|SEARCH) jobs USING (COVERING )?INDEX ${INDEX}`))
          assert.deepEqual(await columnsReadFromWalkedRows(query), [])
        }
      }
    })

    test(`${name}: the same jobs, order and total as reading every match`, async () => {
      const now = new Date('2026-12-31T12:00:00Z')
      const sorts = {
        relevance: 'bm25(jobs_fts, 10.0, 6.0, 1.0, 4.0), created_at DESC, jobs.id',
        newest: 'created_at DESC, jobs.id',
        salary_desc: 'COALESCE(salary_max, salary_min) IS NULL, COALESCE(salary_max, salary_min) DESC, created_at DESC, jobs.id'
      }
      for (const text of [COMMON, RARE, 'nothinglikeit']) {
        const { where, args, match } = jobFilterClauses({ ...filters, text }, now)
        for (const sort of ['relevance', 'newest', 'salary_desc'] as const) {
          const { rows } = await db.execute({ sql: `SELECT jobs.id FROM ${jobsFrom(match)} WHERE ${where.join(' AND ')} ORDER BY ${sorts[sort]}`, args })
          const expected = rows.map((row) => String(row.id))
          for (const offset of [0, 20, 5000]) {
            const { data, total } = await JobModel.getAll({ ...filters, text, sort, limit: 20, offset }, now)
            assert.deepEqual(data.map(({ id }) => id), expected.slice(offset, offset + 20), `${text}, ${sort}, from ${offset}`)
            assert.equal(total, expected.length)
          }
          if (sort === 'relevance') assert.deepEqual(await JobModel.searchIds({ ...filters, ...page, text }, 50, now), expected.slice(0, 50))
        }
      }
    })
  }

  test('the made-up words are on both sides of the limit for reading rows', async () => {
    const matches = async (word: string) => Number((await db.execute({ sql: 'SELECT COUNT(*) AS n FROM jobs_fts WHERE jobs_fts MATCH ?', args: [word] })).rows[0].n)
    assert.ok(await matches(COMMON) > FEW_MATCHES)
    assert.ok(await matches(RARE) > 0 && await matches(RARE) <= FEW_MATCHES)
  })
})
