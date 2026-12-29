import { db } from '../db/database.js'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'

// Brings `job_vectors` (migration 029) in line with `job_embeddings`: the vectors that are missing
// or were made again are copied, those of jobs without a vector any more are deleted (#354). The
// comparing is done with reads; the writes are short transactions. It can stop at any point, and
// the next run finds what is left.
export async function copyJobVectors (writer: ShortWriter = createShortWriter()): Promise<{ copied: number, deleted: number }> {
  const { rows: gone } = await db.execute('SELECT job_id FROM job_vectors WHERE job_id NOT IN (SELECT job_id FROM job_embeddings)')
  await writer.write(gone.map((row) => ({ sql: 'DELETE FROM job_vectors WHERE job_id = ?', args: [row.job_id] })))

  const { rows: due } = await db.execute(`
    SELECT job_embeddings.job_id
    FROM job_embeddings LEFT JOIN job_vectors ON job_vectors.job_id = job_embeddings.job_id
    WHERE job_vectors.model IS NOT job_embeddings.model OR job_vectors.text_hash IS NOT job_embeddings.text_hash
    ORDER BY job_embeddings.rowid
  `)
  await writer.write(due.map((row) => ({
    sql: `
      INSERT INTO job_vectors (job_id, model, text_hash, embedding)
      SELECT job_id, model, text_hash, vector8(embedding) FROM job_embeddings WHERE job_id = ?
      ON CONFLICT (job_id) DO UPDATE SET
        model = excluded.model, text_hash = excluded.text_hash, embedding = excluded.embedding
    `,
    args: [row.job_id]
  })))
  return { copied: due.length, deleted: gone.length }
}
