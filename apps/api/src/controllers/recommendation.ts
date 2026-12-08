import type { Request, Response } from 'express'
import { z } from 'zod'
import { RecommendationModel } from '../models/recommendation.js'
import { recommendationFiltersSchema } from '../schemas/job.js'

// "Recommended for you". Runs behind requireAuth, so `req.user` is set.
export class RecommendationController {
  static async getAll (req: Request, res: Response) {
    const result = recommendationFiltersSchema.safeParse(req.query)

    if (!result.success) {
      return res.status(400).json({
        error: 'Invalid query parameters',
        details: z.flattenError(result.error).fieldErrors
      })
    }

    return res.json(await RecommendationModel.forUser(req.user!.id, result.data))
  }
}
