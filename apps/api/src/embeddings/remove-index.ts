import { db } from '../db/database.js'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'

// Removes the vector index that migration 027 made (#354). Its 23,000 neighbour lists took 80 KB
// each: 1.9 GB of a free plan of 5 GB, for a search that a plain pass over the vectors answers
// exactly (EmbeddingModel.nearestJobs, which no longer reads the index).
//
// Not a migration: `DROP INDEX` frees every page of the index in one transaction, which on
// production would lock the database for as long as it takes to read 1.9 GB. libSQL keeps the lists
// in an ordinary table named after the index, so this empties that table a few rows per transaction,
// and drops the index once it is empty. It can stop at any point: the next run goes on. The vectors
// themselves (`job_embeddings`) are never touched.
export const JOB_VECTOR_INDEX = 'job_embeddings_vector'
const LISTS = `${JOB_VECTOR_INDEX}_shadow`

export interface IndexRemoval {
  // started: the time was up, the next run goes on. failed: the index stays as it is.
  state: 'removed' | 'started' | 'failed'
  // Neighbour lists deleted by this run, and left
  removed: number
  remaining: number
  error?: string
}

const exists = async (type: 'index' | 'table', name: string) =>
  (await db.execute({ sql: 'SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?', args: [type, name] })).rows.length > 0

// Null when there is no index left to remove
export async function removeJobVectorIndex ({
  writer = createShortWriter({ startSize: 1 }),
  maxMs = Number.POSITIVE_INFINITY,
  // Lists read and deleted before the clock is looked at again
  chunk = 200,
  logger = console,
  now = Date.now
}: {
  writer?: ShortWriter
  maxMs?: number
  chunk?: number
  logger?: Pick<Console, 'info'>
  now?: () => number
} = {}): Promise<IndexRemoval | null> {
  if (!await exists('index', JOB_VECTOR_INDEX)) return null
  const started = now()
  let removed = 0
  try {
    if (await exists('table', LISTS)) {
      while (now() - started < maxMs) {
        const { rows } = await db.execute({ sql: `SELECT index_key FROM ${LISTS} LIMIT ?`, args: [chunk] })
        if (rows.length === 0) break
        await writer.write(
          rows.map((row) => ({ sql: `DELETE FROM ${LISTS} WHERE index_key = ?`, args: [row.index_key] })),
          (count) => { removed += count }
        )
        if (removed % 2000 < chunk) logger.info(`Vector index: ${removed} lists removed (${((now() - started) / 1000).toFixed(0)}s)`)
      }
      const { rows: [left] } = await db.execute(`SELECT COUNT(*) AS n FROM ${LISTS}`)
      if (Number(left.n) > 0) return { state: 'started', removed, remaining: Number(left.n) }
    }
    await db.execute(`DROP INDEX IF EXISTS ${JOB_VECTOR_INDEX}`)
    return { state: 'removed', removed, remaining: 0 }
  } catch (error) {
    // Searches don't need the index and vectors are saved with or without it: the run goes on
    return { state: 'failed', removed, remaining: 0, error: error instanceof Error ? error.message : String(error) }
  }
}

export function describeIndexRemoval ({ state, removed, remaining, error }: IndexRemoval): string {
  if (state === 'failed') return `WARNING: the old vector index could not be removed (${removed} lists removed): ${error}`
  if (state === 'started') return `Old vector index: ${removed} lists removed, ${remaining} left for the next run`
  return `Old vector index: removed (its last ${removed} lists)`
}
