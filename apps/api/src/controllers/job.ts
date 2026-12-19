import type { Request, Response } from 'express'
import { z } from 'zod'
import type { EmbedderSource } from '../embeddings/embedder.js'
import { EmbeddingModel, NEAREST_K } from '../models/embedding.js'
import { JobModel } from '../models/job.js'
import { fuse } from '../models/matching.js'
import { RecommendationModel } from '../models/recommendation.js'
import { toJob } from '../models/job.js'
import { jobFiltersSchema, searchModeSchema } from '../schemas/job.js'
import type { SemanticSearchResponse } from '../types.js'

export const SEMANTIC_UNAVAILABLE = 'Search by meaning is unavailable right now. Try a keyword search.'

export function createJobController (embedder: EmbedderSource) {
  return {
    // Express 5 forwards rejected promises to the error handler, so no try/catch is needed
    async getAll (req: Request, res: Response) {
      const result = jobFiltersSchema.safeParse(req.query)
      const modeResult = searchModeSchema.safeParse(req.query)

      if (!result.success || !modeResult.success) {
        return res.status(400).json({
          error: 'Invalid query parameters',
          details: {
            ...(result.success ? {} : z.flattenError(result.error).fieldErrors),
            ...(modeResult.success ? {} : z.flattenError(modeResult.error).fieldErrors)
          }
        })
      }

      // Search by meaning (#233): the jobs whose vectors are nearest the text's, fused with the best
      // keyword matches (reciprocal rank fusion), which won the matching eval over either alone
      // (docs/agent_eval.md). `sort` does not apply. Without text there is nothing to embed: a
      // keyword search.
      const { text, limit, offset, sort: _sort, ...filters } = result.data
      if (modeResult.data.mode === 'semantic' && text?.trim()) {
        const started = performance.now()
        const model = await embedder()
        if (!model) return res.status(503).json({ error: SEMANTIC_UNAVAILABLE })
        const loaded = performance.now()
        const [vector] = await model.embed([text.trim()], 'query')
        const embedded = performance.now()
        const [near, byKeyword] = await Promise.all([
          EmbeddingModel.nearestJobs(model.model, vector, filters),
          JobModel.searchIds(result.data, NEAREST_K)
        ])
        const ranked = fuse([near.map(({ id }) => id), byKeyword])
        const page = ranked.slice(offset, offset + limit)
        // A keyword match outside the nearest jobs gets its similarity here; a job ingested since
        // the last `pnpm embed` has none yet
        const similarity = new Map(near.map(({ id, similarity }) => [id, similarity]))
        const missing = page.filter((id) => !similarity.has(id))
        for (const [id, value] of await EmbeddingModel.similarities(model.model, vector, missing)) similarity.set(id, value)
        const rows = await RecommendationModel.rows(page)
        const searched = performance.now()
        // How long each step took, in the browser's network panel (and for the cold-start numbers)
        res.set('Server-Timing', [
          `model;dur=${(loaded - started).toFixed(0)}`,
          `embed;dur=${(embedded - loaded).toFixed(0)}`,
          `db;dur=${(searched - embedded).toFixed(0)}`
        ].join(', '))
        const body: SemanticSearchResponse = {
          data: page.flatMap((id) => {
            const row = rows.get(id)
            const value = similarity.get(id)
            return row ? [{ ...toJob(row), similarity: value === undefined ? null : Math.round(value * 1000) / 1000 }] : []
          }),
          total: ranked.length,
          limit,
          offset,
          mode: 'semantic'
        }
        return res.json(body)
      }

      return res.json(await JobModel.getAll(result.data))
    },

    getById: JobController.getById
  }
}

export class JobController {

  static async getById (req: Request<{ id: string }>, res: Response) {
    const job = await JobModel.getById(req.params.id)

    if (!job) {
      return res.status(404).json({ error: 'Job not found' })
    }

    return res.json(job)
  }
}
