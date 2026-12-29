import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createShortWriter } from '../src/db/short-writes.js'

// A database where each statement takes `msPerStatement`, on a clock the test owns
function fakeDatabase (msPerStatement: number | ((statement: string) => number)) {
  let clock = 0
  const batches: string[][] = []
  return {
    batches,
    now: () => clock,
    async write (statements: unknown[]) {
      const batch = statements as string[]
      for (const statement of batch) clock += typeof msPerStatement === 'number' ? msPerStatement : msPerStatement(statement)
      batches.push(batch)
      return batch.map(() => ({ rowsAffected: 1 }))
    }
  }
}
const list = (count: number, name = 's') => Array.from({ length: count }, (_, index) => `${name}${index}`)

describe('short write transactions (#354)', () => {
  test('writes every statement once, in order, and returns the rows of each', async () => {
    const database = fakeDatabase(1)
    const writer = createShortWriter({ ...database, pauseMs: 0 })
    const rows = await writer.write(list(257))
    assert.deepEqual(database.batches.flat(), list(257))
    assert.equal(rows.length, 257)
  })

  test('expensive statements stay in transactions of the target length', async () => {
    // What one vector cost production with the index: 200 to 250 ms
    const database = fakeDatabase(240)
    const writer = createShortWriter({ ...database, startSize: 1, targetMs: 500, pauseMs: 0 })
    await writer.write(list(50))
    assert.ok(database.batches.every((batch) => batch.length <= 2))
    assert.ok(writer.longestMs <= 500)
  })

  test('cheap statements are grouped, up to the maximum', async () => {
    const database = fakeDatabase(0.1)
    const writer = createShortWriter({ ...database, startSize: 1, maxSize: 100, pauseMs: 0 })
    await writer.write(list(1000))
    assert.equal(Math.max(...database.batches.map((batch) => batch.length)), 100)
    assert.ok(database.batches.length < 20)
  })

  test('shrinks at once when statements become expensive, and remembers it for the next list', async () => {
    const database = fakeDatabase((statement) => statement.startsWith('slow') ? 100 : 1)
    const writer = createShortWriter({ ...database, startSize: 10, targetMs: 500, pauseMs: 0 })
    await writer.write([...list(300, 'fast'), ...list(200, 'slow')])
    const slow = database.batches.filter((batch) => batch.every((statement) => statement.startsWith('slow')))
    // At most the first transaction that meets them is too long
    assert.ok(slow.slice(1).every((batch) => batch.length <= 5))
    const before = database.batches.length
    await writer.write(list(10, 'slow'))
    assert.ok(database.batches[before].length <= 5)
  })

  test('a failure reports what was written before it', async () => {
    let calls = 0
    const writer = createShortWriter({
      startSize: 5,
      maxSize: 5,
      pauseMs: 0,
      write: async (statements) => {
        if (++calls === 3) throw new Error('database is locked')
        return statements.map(() => ({ rowsAffected: 1 }))
      }
    })
    let written = 0
    await assert.rejects(writer.write(list(20) as never, (count) => { written += count }), /locked/)
    assert.equal(written, 10)
  })
})
