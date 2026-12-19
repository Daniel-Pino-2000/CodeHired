import { type NextFunction, type Request, type Response, Router } from 'express'
import { CONFIG } from '../config.js'
import { currentUser } from '../middlewares/auth.js'
import { notFound } from '../middlewares/errors.js'
import { ModelCallModel } from '../models/model-calls.js'

export interface AdminRouterOptions {
  // User ids allowed to see the admin pages (ADMIN_USER_IDS); anyone else gets 404
  adminIds?: ReadonlySet<number>
  // The model provider's requests in any 24 hours, drawn on the calls chart (AI_MODEL_REQUESTS_PER_DAY)
  modelRequestsPerDay?: number
  // The site's own token budget per UTC day, drawn on the tokens chart (AGENT_DAILY_TOKEN_BUDGET)
  siteTokensPerDay?: number
}

const MAX_DAYS = 90
const DEFAULT_DAYS = 30

// There is no admin role: a user-id allowlist gates these routes, and they answer 404 to everyone
// else, signed in or not, exactly as a route that doesn't exist would (#232)
export function createAdminRouter ({
  adminIds = CONFIG.ADMIN_USER_IDS,
  modelRequestsPerDay = CONFIG.AI_MODEL_REQUESTS_PER_DAY,
  siteTokensPerDay = CONFIG.AGENT_DAILY_TOKEN_BUDGET
}: AdminRouterOptions = {}) {
  const router = Router()

  router.use(async (req: Request, res: Response, next: NextFunction) => {
    const user = adminIds.size > 0 ? await currentUser(req) : null
    if (!user || !adminIds.has(user.id)) return notFound(req, res)
    req.user = user
    next()
  })

  // GET /admin/ai?days=30: the agent's model calls, from the anonymous call rows
  router.get('/ai', async (req: Request, res: Response) => {
    const asked = Number(req.query.days)
    const days = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_DAYS) : DEFAULT_DAYS
    const stats = await ModelCallModel.stats(days)
    res.set('Cache-Control', 'no-store').json({ ...stats, modelRequestsPerDay, siteTokensPerDay })
  })

  return router
}
