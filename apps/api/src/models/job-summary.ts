import { db } from '../db/database.js'

// Finished AI summaries, one per job (migration 012)
export class JobSummaryModel {
  static async get (jobId: string): Promise<string | undefined> {
    const { rows } = await db.execute({ sql: 'SELECT summary FROM job_summaries WHERE job_id = ?', args: [jobId] })
    return rows.length > 0 ? String(rows[0].summary) : undefined
  }

  // Two requests for the same job can both reach the model; the first to finish is kept
  static async save (jobId: string, summary: string, model: string) {
    await db.execute({
      sql: 'INSERT INTO job_summaries (job_id, summary, model) VALUES (?, ?, ?) ON CONFLICT (job_id) DO NOTHING',
      args: [jobId, summary, model]
    })
  }
}
