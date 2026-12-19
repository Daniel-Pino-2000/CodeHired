import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import type { EmbedderSource } from '../embeddings/embedder.js'
import { requireAuth } from '../middlewares/auth.js'
import { MatchModel } from '../models/matching.js'
import { matchesFiltersSchema } from '../schemas/job.js'

// GET /me/matches (#233): "Jobs that match your resume". Listed jobs ranked by how close their
// text is to the uploaded resume's (sentence embeddings), combined with the fit score unless
// `ranking=embedding`. The resume's vector is made on upload, or here on first use.
export function createMatchesRouter (embedder: EmbedderSource) {
  const router = Router()
  router.use(requireAuth)
  router.get('/', async (req: Request, res: Response) => {
    const result = matchesFiltersSchema.safeParse(req.query)
    if (!result.success) {
      return res.status(400).json({ error: 'Invalid query parameters', details: z.flattenError(result.error).fieldErrors })
    }
    res.set('Cache-Control', 'private, no-store')
    return res.json(await MatchModel.forUser(req.user!.id, await embedder(), result.data))
  })
  return router
}
