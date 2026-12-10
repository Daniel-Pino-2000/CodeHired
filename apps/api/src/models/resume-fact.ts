import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import type { ResumeFact } from '../types.js'

function toFact (row: Row): ResumeFact {
  return {
    topic: String(row.topic),
    question: String(row.question),
    answer: String(row.answer),
    updatedAt: String(row.updated_at)
  }
}

// The `resume_facts` table: the user's answers to the agent's gap questions (#135)
export class ResumeFactModel {
  static async list (userId: number): Promise<ResumeFact[]> {
    const { rows } = await db.execute({
      sql: 'SELECT * FROM resume_facts WHERE user_id = ? ORDER BY updated_at, topic',
      args: [userId]
    })
    return rows.map(toFact)
  }

  static async count (userId: number): Promise<number> {
    const { rows } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM resume_facts WHERE user_id = ?', args: [userId] })
    return Number(rows[0].n)
  }

  static async put (userId: number, fact: Omit<ResumeFact, 'updatedAt'>): Promise<ResumeFact> {
    const { rows } = await db.execute({
      sql: `
        INSERT INTO resume_facts (user_id, topic, question, answer) VALUES (?, ?, ?, ?)
        ON CONFLICT (user_id, topic) DO UPDATE SET
          question   = excluded.question,
          answer     = excluded.answer,
          updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        RETURNING *
      `,
      args: [userId, fact.topic, fact.question, fact.answer]
    })
    return toFact(rows[0])
  }

  // True when there was an answer to delete
  static async remove (userId: number, topic: string): Promise<boolean> {
    const { rowsAffected } = await db.execute({
      sql: 'DELETE FROM resume_facts WHERE user_id = ? AND topic = ?',
      args: [userId, topic]
    })
    return rowsAffected > 0
  }
}
