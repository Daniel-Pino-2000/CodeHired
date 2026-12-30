import { db } from '../db/database.js'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'

// Removes what `job_vectors` (migration 029) replaced: the table `job_embeddings` of migration 027
// and its vector index (#354). For 23,000 jobs the index's neighbour lists took 1.9 GB of a free
// plan of 5 GB.
//
// Not a migration: `DROP INDEX` frees every page of the index in one transaction, which on
// production would lock the database for as long as it takes to go through 1.9 GB. libSQL keeps the
// lists in an ordinary table named after the index, so this empties that table a few rows per
// transaction, drops the index once nothing is left in it, then does the same with the old vectors.
// It can stop at any point: the next run goes on. Nothing reads or writes either of them any more.
export const OLD_TABLE = 'job_embeddings'
export const OLD_INDEX = 'job_embeddings_vector'
const LISTS = `${OLD_INDEX}_shadow`

export interface OldVectorsRemoval {
  // started: the time was up, the next run goes on. failed: the rest stays as it is.
  state: 'removed' | 'started' | 'failed'
  // Rows (neighbour lists and vectors) deleted by this run, and left
  removed: number
  remaining: number
  error?: string
}

const exists = async (type: 'index' | 'table', name: string) =>
  (await db.execute({ sql: 'SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?', args: [type, name] })).rows.length > 0

const count = async (table: string) =>
  await exists('table', table) ? Number((await db.execute(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n) : 0

// Null when there is nothing left to remove
export async function removeOldVectors ({
  writer = createShortWriter({ startSize: 1 }),
  maxMs = Number.POSITIVE_INFINITY,
  // Rows read and deleted before the clock is looked at again
  chunk = 200,
  logger = console,
  now = Date.now
}: {
  writer?: ShortWriter
  maxMs?: number
  chunk?: number
  logger?: Pick<Console, 'info'>
  now?: () => number
} = {}): Promise<OldVectorsRemoval | null> {
  if (!await exists('table', OLD_TABLE)) return null
  const started = now()
  let removed = 0

  // Deletes the table's rows until none is left (true) or the time is up (false)
  async function empty (table: string): Promise<boolean> {
    if (!await exists('table', table)) return true
    while (now() - started < maxMs) {
      const { rows } = await db.execute({ sql: `SELECT rowid AS id FROM ${table} LIMIT ?`, args: [chunk] })
      if (rows.length === 0) return true
      const before = removed
      await writer.write(
        'remove old vectors',
        rows.map((row) => ({ sql: `DELETE FROM ${table} WHERE rowid = ?`, args: [row.id] })),
        (written) => { removed += written }
      )
      if (Math.floor(removed / 2000) > Math.floor(before / 2000)) {
        logger.info(`Old vectors: ${removed} rows removed (${((now() - started) / 1000).toFixed(0)}s)`)
      }
    }
    return false
  }

  try {
    if (await empty(LISTS)) {
      await db.execute(`DROP INDEX IF EXISTS ${OLD_INDEX}`)
      if (await empty(OLD_TABLE)) {
        await db.execute(`DROP TABLE ${OLD_TABLE}`)
        return { state: 'removed', removed, remaining: 0 }
      }
    }
    return { state: 'started', removed, remaining: await count(LISTS) + await count(OLD_TABLE) }
  } catch (error) {
    // Nothing depends on this: the run goes on
    return { state: 'failed', removed, remaining: 0, error: error instanceof Error ? error.message : String(error) }
  }
}

export function describeRemoval ({ state, removed, remaining, error }: OldVectorsRemoval): string {
  if (state === 'failed') return `WARNING: the old vectors and their index could not be removed (${removed} rows were): ${error}`
  if (state === 'started') return `Old vectors and their index: ${removed} rows removed, ${remaining} left for the next run`
  return `Old vectors and their index: removed (the last ${removed} rows)`
}
