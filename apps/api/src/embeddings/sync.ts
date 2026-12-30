import { createShortWriter, describeWrite, type ShortWriter } from '../db/short-writes.js'
import { EmbeddingModel } from '../models/embedding.js'
import type { Embedder } from './embedder.js'
import { removeOldVectors, type OldVectorsRemoval } from './remove-old-vectors.js'

export interface SyncSummary {
  model: string
  embedded: number
  deleted: number
  // Listed jobs still without a vector (a run with a `limit` or `maxMs` leaves the rest for the next one)
  remaining: number
  // Listed jobs with a vector from this model
  total: number
  durationMs: number
  // The longest write transaction of the run: how long another write may have waited
  longestWriteMs: number
  // What this run did about the index and table of migration 027; null when it had nothing to do
  oldVectors: OldVectorsRemoval | null
}

// Brings the job vectors up to date (#233): deletes the vectors of jobs that are no longer listed,
// then embeds the listed jobs that have none from this model or whose text changed. Run by
// `pnpm embed` after each ingestion; a job is embedded once, and again only when it changes.
// `maxMs` stops starting new batches after that long: every batch written is kept, and the next run
// goes on from there (the first run had all ~16,000 listed jobs to embed, about 35 minutes on
// GitHub's 4-core runner).
//
// The vectors are written in short transactions (#354): one vector in the first, then as many as fit
// half a second. Once every listed job has its vector, the time left goes to removing the index and
// table that `job_vectors` replaced (see remove-old-vectors.ts).
export async function syncJobVectors (embedder: Embedder, {
  limit = Number.MAX_SAFE_INTEGER,
  // Texts per embed() call (the model still reads them one at a time), and jobs read, embedded and
  // written before the clock is looked at again
  batchSize = 16,
  writeSize = 200,
  maxMs = Number.POSITIVE_INFINITY,
  logger = console,
  now = Date.now,
  writer = createShortWriter({ startSize: 1, onSlow: (write) => logger.info(`Slow write transaction: ${describeWrite(write)}`) })
}: {
  limit?: number
  batchSize?: number
  writeSize?: number
  maxMs?: number
  logger?: Pick<Console, 'info'>
  now?: () => number
  writer?: ShortWriter
} = {}): Promise<SyncSummary> {
  const started = now()
  const deleted = await EmbeddingModel.deleteStaleJobVectors(embedder.model, writer)

  let embedded = 0
  while (embedded < limit && now() - started < maxMs) {
    const jobs = await EmbeddingModel.jobsToEmbed(embedder.model, Math.min(writeSize, limit - embedded))
    if (jobs.length === 0) break
    const vectors: Array<{ id: string, textHash: string, vector: Float32Array }> = []
    for (let start = 0; start < jobs.length; start += batchSize) {
      const batch = jobs.slice(start, start + batchSize)
      const embeddings = await embedder.embed(batch.map(({ text }) => text), 'document')
      batch.forEach(({ id, textHash }, index) => vectors.push({ id, textHash, vector: embeddings[index] }))
    }
    await writer.write('save vectors', EmbeddingModel.saveJobVectorStatements(embedder.model, vectors))
    embedded += jobs.length
    logger.info(`Embedded ${embedded} jobs (${((now() - started) / 1000).toFixed(0)}s)`)
  }

  const remaining = await EmbeddingModel.countJobsToEmbed(embedder.model)
  const oldVectors = remaining === 0
    ? await removeOldVectors({ writer, maxMs: maxMs - (now() - started), logger, now })
    : null

  return {
    model: embedder.model,
    embedded,
    deleted,
    remaining,
    total: await EmbeddingModel.countJobVectors(embedder.model),
    durationMs: now() - started,
    longestWriteMs: writer.longestMs,
    oldVectors
  }
}
