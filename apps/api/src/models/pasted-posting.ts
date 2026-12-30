import { db } from '../db/database.js'
import type { PastedPosting } from '../types.js'

// A query sent before migration 031 has run on this database. The deploy and the migration are two
// separate steps, and the job page must work in between
const isMissingTable = (error: unknown) => error instanceof Error && /no such table: (?:main\.)?pasted_postings/.test(error.message)

// The `pasted_postings` table (#359): the full posting a user pasted for a preview-only job. Every
// query names the user, so nobody else's text is ever read. The text and its reading never reach a log.
export class PastedPostingModel {
  static async get (userId: number, jobId: string): Promise<PastedPosting | null> {
    try {
      const { rows: [row] } = await db.execute({
        sql: 'SELECT text, updated_at FROM pasted_postings WHERE user_id = ? AND job_id = ?',
        args: [userId, jobId]
      })
      return row ? { text: String(row.text), updatedAt: String(row.updated_at) } : null
    } catch (error) {
      if (isMissingTable(error)) return null
      throw error
    }
  }

  // Whether the user has room for a text on this job: they have one there already, or fewer than `max`
  static async hasRoom (userId: number, jobId: string, max: number): Promise<boolean> {
    const { rows: [row] } = await db.execute({
      sql: 'SELECT COUNT(*) AS others FROM pasted_postings WHERE user_id = ? AND job_id <> ?',
      args: [userId, jobId]
    })
    return Number(row.others) < max
  }

  // A new text drops what the agent read in the old one
  static async put (userId: number, jobId: string, text: string): Promise<PastedPosting> {
    const { rows: [row] } = await db.execute({
      sql: `
        INSERT INTO pasted_postings (user_id, job_id, text) VALUES (?, ?, ?)
        ON CONFLICT (user_id, job_id) DO UPDATE SET
          text       = excluded.text,
          reading    = NULL,
          updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        RETURNING text, updated_at
      `,
      args: [userId, jobId, text]
    })
    return { text: String(row.text), updatedAt: String(row.updated_at) }
  }

  static async remove (userId: number, jobId: string): Promise<void> {
    await db.execute({ sql: 'DELETE FROM pasted_postings WHERE user_id = ? AND job_id = ?', args: [userId, jobId] })
  }
}
