import type { Request, Response } from 'express'
import { z } from 'zod'
import { SavedSearchModel } from '../models/saved-search.js'
import { MAX_SAVED_SEARCHES, savedSearchSchema } from '../schemas/saved-search.js'

type IdParams = { id: string }

const idSchema = z.coerce.number().int().positive()
const tokenSchema = z.string().trim().min(16).max(64)

// The signed-in user's job alerts (#22). Every handler but unsubscribe runs behind requireAuth.
export class SavedSearchController {
  static async getAll (req: Request, res: Response) {
    const data = await SavedSearchModel.getAll(req.user!.id)
    return res.json({ data, total: data.length })
  }

  // 201 with the new alert, 200 when the same filters were already saved (with the new
  // frequency), 409 past the limit
  static async create (req: Request, res: Response) {
    const result = savedSearchSchema.safeParse(req.body)
    if (!result.success) {
      return res.status(400).json({ error: 'Invalid request body', details: z.flattenError(result.error).fieldErrors })
    }

    const created = await SavedSearchModel.create(req.user!.id, result.data)
    if (created.status === 'limit') {
      return res.status(409).json({ error: `You can have at most ${MAX_SAVED_SEARCHES} alerts: delete one first` })
    }
    return res.status(created.status === 'created' ? 201 : 200).json(created.search)
  }

  static async remove (req: Request<IdParams>, res: Response) {
    const id = idSchema.safeParse(req.params.id)
    if (!id.success || !(await SavedSearchModel.remove(req.user!.id, id.data))) {
      return res.status(404).json({ error: 'Alert not found' })
    }
    return res.sendStatus(204)
  }

  // POST /alerts/unsubscribe?token=: the link in every alert email (through the web page) and the
  // List-Unsubscribe-Post one-click request of mail clients. Never on GET: mail clients and
  // scanners open links on their own.
  static async unsubscribe (req: Request, res: Response) {
    const token = tokenSchema.safeParse(req.query.token)
    if (!token.success || !(await SavedSearchModel.unsubscribe(token.data))) {
      return res.status(404).json({ error: 'This alert was already removed' })
    }
    return res.sendStatus(204)
  }
}
