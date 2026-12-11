import { Router } from 'express'
import { CONFIG } from '../config.js'
import { createAccountController } from '../controllers/account.js'
import { authRateLimit, requireAuth } from '../middlewares/auth.js'
import type { RateLimitOptions } from '../middlewares/rate-limit.js'
import type { ResumeStorage } from '../resume/storage.js'

// DELETE /me: delete the signed-in account and all its data (#152). A function, so every app (and
// every test) gets its own storage and rate-limit counters. Only failed attempts count, like
// logins: a wrong password is a guess at it.
export function createAccountRouter ({ storage, rateLimit = CONFIG.AUTH_RATE_LIMIT }: { storage: ResumeStorage | null, rateLimit?: RateLimitOptions }) {
  const router = Router()
  const controller = createAccountController(storage)

  router.delete('/', authRateLimit(rateLimit, { skipSuccessfulRequests: true }), requireAuth, controller.remove)

  return router
}
