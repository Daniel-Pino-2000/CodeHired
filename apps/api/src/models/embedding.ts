import type { InStatement, InValue } from '@libsql/client'
import { db } from '../db/database.js'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'
import { jobText, jobTextHash, toBlob, fromBlob, resumeTextHash } from '../embeddings/text.js'
import type { RankFilters } from './recommendation.js'
import { jobFilterClauses } from './job.js'
import { LISTED } from './listed.js'

// The vectors of jobs and resumes (#233, migration 027) and the searches over them.

// How many nearest jobs are kept before the filters apply: more than a page, since a narrow filter
// can leave fewer than this, which the responses say (`total`).
export const NEAREST_K = 300

export interface JobToEmbed {
  id: string
  text: string
  textHash: string
}

export interface NearJob {
  id: string
  // Cosine similarity, -1 to 1 (1: the same direction)
  similarity: number
}

export class EmbeddingModel {
  // Listed jobs with no vector from `model`, or whose text changed since: the oldest first, so a
  // run cut short still makes progress through the backlog. Only ids and hashes are read for every
  // listed job; the text only for the ones due.
  static async jobsToEmbed (model: string, limit: number): Promise<JobToEmbed[]> {
    const ids = await EmbeddingModel.idsToEmbed(model)
    const due: JobToEmbed[] = []
    for (let start = 0; start < Math.min(ids.length, limit); start += 200) {
      const chunk = ids.slice(start, Math.min(start + 200, limit))
      const { rows } = await db.execute({
        sql: `SELECT id, title, technologies, description_text, content_hash FROM jobs WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        args: chunk
      })
      const byId = new Map(rows.map((row) => [String(row.id), row]))
      for (const id of chunk) {
        const row = byId.get(id)
        if (!row) continue
        due.push({
          id,
          textHash: jobTextHash(row.content_hash as string | null, id),
          text: jobText({
            title: String(row.title),
            technologies: JSON.parse(String(row.technologies)) as string[],
            description: String(row.description_text)
          })
        })
      }
    }
    return due
  }

  private static async idsToEmbed (model: string): Promise<string[]> {
    const { rows } = await db.execute(`
      SELECT jobs.id, jobs.content_hash, job_embeddings.model AS vector_model, job_embeddings.text_hash
      FROM jobs LEFT JOIN job_embeddings ON job_embeddings.job_id = jobs.id
      WHERE ${LISTED.join(' AND ')}
      ORDER BY jobs.first_seen_at, jobs.id
    `)
    return rows
      .filter((row) => row.vector_model !== model || row.text_hash !== jobTextHash(row.content_hash as string | null, String(row.id)))
      .map((row) => String(row.id))
  }

  static async countJobsToEmbed (model: string): Promise<number> {
    return (await EmbeddingModel.idsToEmbed(model)).length
  }

  static saveJobVectorStatements (model: string, vectors: ReadonlyArray<{ id: string, textHash: string, vector: Float32Array }>): InStatement[] {
    return vectors.map(({ id, textHash, vector }) => ({
      sql: `
        INSERT INTO job_embeddings (job_id, model, text_hash, embedding) VALUES (?, ?, ?, ?)
        ON CONFLICT (job_id) DO UPDATE SET
          model = excluded.model, text_hash = excluded.text_hash, embedding = excluded.embedding,
          embedded_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      `,
      args: [id, model, textHash, toBlob(vector)]
    }))
  }

  // Vectors of jobs that are no longer listed (closed, a copy, past their deadline, deleted) or
  // that another model made. Returns how many were deleted. Found with a read first, which locks
  // nobody, then deleted in short transactions (#354).
  static async deleteStaleJobVectors (model: string, writer: ShortWriter = createShortWriter({ startSize: 1 })): Promise<number> {
    const { rows } = await db.execute({
      sql: `
        SELECT job_id FROM job_embeddings
        WHERE model <> ? OR job_id NOT IN (SELECT jobs.id FROM jobs WHERE ${LISTED.join(' AND ')})
      `,
      args: [model]
    })
    await writer.write(rows.map((row) => ({ sql: 'DELETE FROM job_embeddings WHERE job_id = ?', args: [row.job_id] })))
    return rows.length
  }

  static async countJobVectors (model: string): Promise<number> {
    const { rows } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM job_embeddings WHERE model = ?', args: [model] })
    return Number(rows[0].n)
  }

  // The listed jobs nearest to `vector` that pass the filters, nearest first, at most NEAREST_K.
  // Compares the query with every vector, with no vector index (#354): the exact answer, from one
  // pass over a table of 45 MB for 23,000 jobs. The approximate index that migration 027 made took
  // 80 KB per job (1.9 GB) and rewrote 1.5 MB for every vector saved. A pass reads as many rows as
  // there are listed jobs, like the count of GET /jobs; the filters apply to the nearest ones only,
  // so no other job is read.
  static async nearestJobs (model: string, vector: Float32Array, filters: RankFilters = {}, k = NEAREST_K, now = new Date()): Promise<NearJob[]> {
    const { sql, args } = EmbeddingModel.nearestJobsQuery(model, vector, filters, k, now)
    const { rows } = await db.execute({ sql, args })
    return rows.map((row) => ({ id: String(row.id), similarity: Number(row.similarity) }))
  }

  // The SQL of nearestJobs, on its own so tests can check its query plan
  static nearestJobsQuery (model: string, vector: Float32Array, filters: RankFilters, k: number, now: Date) {
    // Semantic search: the text is the query vector, not a keyword filter
    const { where, args } = jobFilterClauses({ ...filters, text: undefined }, now)
    const allArgs: Record<string, InValue> = { ...args, query: toBlob(vector), k, model }
    return {
      sql: `
        SELECT jobs.id, 1 - nearest.distance AS similarity
        FROM (
          SELECT job_id, vector_distance_cos(embedding, @query) AS distance
          FROM job_embeddings WHERE model = @model
          ORDER BY distance LIMIT @k
        ) AS nearest
        JOIN jobs ON jobs.id = nearest.job_id
        LEFT JOIN companies ON companies.id = jobs.company_id
        WHERE ${where.join(' AND ')}
        ORDER BY similarity DESC, jobs.id
      `,
      args: allArgs
    }
  }

  // Exact similarities to `vector` of the given jobs' vectors (jobs without one are left out)
  static async similarities (model: string, vector: Float32Array, ids: readonly string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>()
    // SQLite allows 32,766 parameters; chunks keep each statement small
    for (let start = 0; start < ids.length; start += 500) {
      const chunk = ids.slice(start, start + 500)
      const { rows } = await db.execute({
        sql: `
          SELECT job_id, 1 - vector_distance_cos(embedding, ?) AS similarity FROM job_embeddings
          WHERE model = ? AND job_id IN (${chunk.map(() => '?').join(', ')})
        `,
        args: [toBlob(vector), model, ...chunk]
      })
      for (const row of rows) result.set(String(row.job_id), Number(row.similarity))
    }
    return result
  }

  static async jobVector (model: string, id: string): Promise<Float32Array | null> {
    const { rows } = await db.execute({ sql: 'SELECT embedding FROM job_embeddings WHERE job_id = ? AND model = ?', args: [id, model] })
    return rows.length > 0 ? fromBlob(rows[0].embedding) : null
  }

  // The resume's vector if it was made by `model` from this text
  static async resumeVector (userId: number, model: string, text: string): Promise<Float32Array | null> {
    const { rows } = await db.execute({
      sql: 'SELECT embedding FROM resume_embeddings WHERE user_id = ? AND model = ? AND text_hash = ?',
      args: [userId, model, resumeTextHash(text)]
    })
    return rows.length > 0 ? fromBlob(rows[0].embedding) : null
  }

  static async saveResumeVector (userId: number, model: string, text: string, vector: Float32Array): Promise<void> {
    await db.execute({
      sql: `
        INSERT INTO resume_embeddings (user_id, model, text_hash, embedding) VALUES (?, ?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          model = excluded.model, text_hash = excluded.text_hash, embedding = excluded.embedding,
          embedded_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      `,
      args: [userId, model, resumeTextHash(text), toBlob(vector)]
    })
  }

  static async removeResumeVector (userId: number): Promise<void> {
    await db.execute({ sql: 'DELETE FROM resume_embeddings WHERE user_id = ?', args: [userId] })
  }
}
