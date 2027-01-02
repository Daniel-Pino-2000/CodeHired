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
const { JobModel } = await import('../src/models/job.js')
await runMigrations()

const INDEX = 'idx_jobs_listed'

interface Query { sql: string, args: InValue[] | Record<string, InValue> }

// The statements that `run` sends
async function sentBy (run: () => Promise<unknown>): Promise<Query[]> {
  const sent: Query[] = []
  const batch = db.batch
  db.batch = (statements, mode) => {
    for (const statement of statements as InStatement[]) {
      sent.push(typeof statement === 'string' ? { sql: statement, args: [] } : { sql: statement.sql, args: statement.args ?? [] })
    }
    return batch.call(db, statements, mode)
  }
  try {
    await run()
  } finally {
    db.batch = batch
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
