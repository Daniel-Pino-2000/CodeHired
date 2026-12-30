import type { InStatement } from '@libsql/client'
import { db } from '../db/database.js'

export interface StoredTags {
  rowid: number
  title: string
  description: string
  technologies: string[]
}

// The `job_tagging` table and the tags of stored jobs (ingest/retag.ts, #359)
export class JobTaggingModel {
  static async progress (): Promise<{ rules: string, lastRowid: number, finished: boolean } | null> {
    const { rows: [row] } = await db.execute('SELECT rules, last_rowid, finished_at FROM job_tagging WHERE id = 1')
    return row ? { rules: String(row.rules), lastRowid: Number(row.last_rowid), finished: row.finished_at !== null } : null
  }

  static async saveProgress (rules: string, lastRowid: number, finished: boolean): Promise<void> {
    await db.execute({
      sql: `
        INSERT INTO job_tagging (id, rules, last_rowid, finished_at)
        VALUES (1, @rules, @lastRowid, CASE WHEN @finished THEN strftime('%Y-%m-%dT%H:%M:%SZ', 'now') END)
        ON CONFLICT (id) DO UPDATE SET
          rules = excluded.rules, last_rowid = excluded.last_rowid, finished_at = excluded.finished_at
      `,
      args: { rules, lastRowid, finished: finished ? 1 : 0 }
    })
  }

  // The next open jobs in the table's own order. Copies too: one is listed when its original closes.
  // Jobs created here (the seed) have the tags they were written with.
  static async openJobsAfter (rowid: number, limit: number): Promise<StoredTags[]> {
    const { rows } = await db.execute({
      sql: `
        SELECT rowid AS row_id, title, description_text, technologies FROM jobs
        WHERE rowid > ? AND closed_at IS NULL AND source <> 'seed' ORDER BY rowid LIMIT ?
      `,
      args: [rowid, limit]
    })
    return rows.map((row) => ({
      rowid: Number(row.row_id),
      title: String(row.title),
      description: String(row.description_text),
      technologies: JSON.parse(String(row.technologies)) as string[]
    }))
  }

  // Only while the job still has the tags that were read: an import may have written it since. The
  // search index follows by its trigger (migration 005).
  static updateStatement (rowid: number, before: string[], after: string[]): InStatement {
    return {
      sql: 'UPDATE jobs SET technologies = ? WHERE rowid = ? AND technologies = ?',
      args: [JSON.stringify(after), rowid, JSON.stringify(before)]
    }
  }
}
