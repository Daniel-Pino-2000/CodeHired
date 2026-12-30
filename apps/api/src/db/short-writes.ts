import type { InStatement } from '@libsql/client'
import { db } from './database.js'

// Many writes, in transactions short enough that nobody waits for them (#354). SQLite (and Turso)
// has one writer at a time: while the import holds a transaction open, the site's own writes wait,
// and give up after a few seconds. `db.batch` is one transaction however long its list is, so a
// fixed size is either slow for cheap statements or a lock of 50 seconds for expensive ones.
//
// This one looks at how long each transaction took and sizes the next one for `targetMs`: it
// shrinks at once and grows at most twofold. Statements keep their order, but a list is no longer
// all or nothing: only for writes that the next run finishes when this one is interrupted.

// Half of the second that a write may hold the database at most
export const TARGET_MS = 500

// A transaction that held the database this long is reported by itself (#401)
export const SLOW_MS = 1000

export interface WriteTiming {
  // What was being written, as the caller names it: never job text or user data, it is logged
  step: string
  statements: number
  // Rows changed. Many for one statement is work that the writer cannot split
  rows: number
  ms: number
}

export const describeWrite = ({ step, statements, rows, ms }: WriteTiming) =>
  `${ms.toFixed(0)} ms (${step}: ${statements} ${statements === 1 ? 'statement' : 'statements'}, ${rows} ${rows === 1 ? 'row' : 'rows'} changed)`

export interface ShortWriterOptions {
  targetMs?: number
  // Statements in the first transaction, before anything was measured
  startSize?: number
  maxSize?: number
  // Between two transactions, so a write that waits gets its turn
  pauseMs?: number
  now?: () => number
  // Told at once about each transaction of SLOW_MS or more
  onSlow?: (write: WriteTiming) => void
  write?: (statements: InStatement[]) => Promise<Array<{ rowsAffected: number }>>
}

export type ShortWriter = ReturnType<typeof createShortWriter>

export function createShortWriter ({
  targetMs = TARGET_MS,
  startSize = 10,
  maxSize = 100,
  pauseMs = 20,
  now = () => performance.now(),
  onSlow = () => {},
  write = (statements) => db.batch(statements, 'write')
}: ShortWriterOptions = {}) {
  let size = Math.min(startSize, maxSize)
  let longest: WriteTiming | null = null
  let wroteBefore = false

  return {
    // Writes every statement and returns the rows they changed, one number per statement.
    // `step` names the work in the log. `onWritten` is told after each transaction how many
    // statements it held, so a caller whose write fails halfway knows what reached the database.
    async write (step: string, statements: readonly InStatement[], onWritten: (count: number) => void = () => {}): Promise<number[]> {
      const rowsAffected: number[] = []
      for (let start = 0; start < statements.length;) {
        const chunk = statements.slice(start, start + size)
        if (wroteBefore && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
        const started = now()
        const results = await write(chunk)
        const ms = now() - started
        wroteBefore = true
        const changed = results.map((result) => result.rowsAffected)
        const timing = { step, statements: chunk.length, rows: changed.reduce((total, count) => total + count, 0), ms }
        if (!longest || ms > longest.ms) longest = timing
        if (ms >= SLOW_MS) onSlow(timing)
        rowsAffected.push(...changed)
        onWritten(chunk.length)
        start += chunk.length

        const fits = Math.floor(chunk.length * targetMs / Math.max(ms, 1))
        // A short last chunk that was fast says little about a full one: it never shrinks the size
        if (ms > targetMs || chunk.length === size) size = Math.max(1, Math.min(fits, size * 2, maxSize))
      }
      return rowsAffected
    },
    // The longest transaction so far, for the run's report; null before the first
    get longest (): WriteTiming | null { return longest },
    get longestMs () { return longest?.ms ?? 0 }
  }
}
