import type { InStatement } from '@libsql/client'
import { db } from '../db/database.js'
import type { ReadSalary } from '../ingest/salary.js'

export interface StoredReading {
  rowid: number
  source: string
  employmentType: string
  title: string
  description: string
  technologies: string[]
  // Whether the source gave the salary, which is then never touched
  salaryFromSource: boolean
  // What was read in the description, if anything
  salary: ReadSalary | null
}

// What is read in the text of stored jobs (ingest/reread.ts, #359, #360), and the `job_tagging`
// table, which holds how far the last pass got
export class JobRereadingModel {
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
  // Jobs created here (the seed) keep what they were written with.
  static async openJobsAfter (rowid: number, limit: number): Promise<StoredReading[]> {
    const { rows } = await db.execute({
      sql: `
        SELECT rowid AS row_id, source, employment_type, title, description_text, technologies,
               salary_min, salary_max, salary_read_as
        FROM jobs
        WHERE rowid > ? AND closed_at IS NULL AND source <> 'seed' ORDER BY rowid LIMIT ?
      `,
      args: [rowid, limit]
    })
    return rows.map((row) => ({
      rowid: Number(row.row_id),
      source: String(row.source),
      employmentType: String(row.employment_type),
      title: String(row.title),
      description: String(row.description_text),
      technologies: JSON.parse(String(row.technologies)) as string[],
      salaryFromSource: row.salary_read_as === null && (row.salary_min !== null || row.salary_max !== null),
      salary: row.salary_read_as === null
        ? null
        : {
            salaryMin: Number(row.salary_min),
            salaryMax: Number(row.salary_max),
            readAs: row.salary_read_as as ReadSalary['readAs']
          }
    }))
  }

  // Only while the job still has the tags that were read: an import may have written it since. The
  // search index follows by its trigger (migration 005).
  static tagsStatement (rowid: number, before: string[], after: string[]): InStatement {
    return {
      sql: 'UPDATE jobs SET technologies = ? WHERE rowid = ? AND technologies = ?',
      args: [JSON.stringify(after), rowid, JSON.stringify(before)]
    }
  }

  // The same for the salary, which the search index does not hold
  static salaryStatement (rowid: number, before: ReadSalary | null, after: ReadSalary | null): InStatement {
    const values = (salary: ReadSalary | null) => [salary?.salaryMin ?? null, salary?.salaryMax ?? null, salary?.readAs ?? null]
    return {
      sql: `
        UPDATE jobs SET salary_min = ?, salary_max = ?, salary_read_as = ?
        WHERE rowid = ? AND salary_min IS ? AND salary_max IS ? AND salary_read_as IS ?
      `,
      args: [...values(after), rowid, ...values(before)]
    }
  }
}
