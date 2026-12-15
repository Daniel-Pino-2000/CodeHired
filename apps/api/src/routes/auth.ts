import { Router } from 'express'
import { CONFIG } from '../config.js'
import { createAuthController } from '../controllers/auth.js'
import { authRateLimit, requireAuth, type RateLimitOptions } from '../middlewares/auth.js'
import { userRateLimit } from '../middlewares/rate-limit.js'
import type { VerificationMail } from '../verification/send.js'

export interface AuthRouterOptions {
  rateLimit?: RateLimitOptions
  // Sends the verification links (#182); null when this server can't email
  verification?: VerificationMail | null
  // POST /resend-verification per user: every limit applies
  resendLimits?: readonly RateLimitOptions[]
}

// A function, so every app (and every test) gets its own rate-limit counters
export function createAuthRouter ({ rateLimit, verification = null, resendLimits = CONFIG.RESEND_VERIFICATION_LIMITS }: AuthRouterOptions = {}) {
  const router = Router()
  const controller = createAuthController(verification)

  // Only failed logins count, so someone who signs in often is never locked out
  router.post('/login', authRateLimit(rateLimit, { skipSuccessfulRequests: true }), controller.login)
  router.post('/register', authRateLimit(rateLimit), controller.register)
  router.post('/logout', controller.logout)
  router.get('/me', controller.me)

  // Email verification (#182). Only failed attempts count against the address: a wrong token is a
  // guess at one. Resending is limited per account, so the daily email budget can't be drained.
  router.post('/verify-email', authRateLimit(rateLimit, { skipSuccessfulRequests: true }), controller.verifyEmail)
  router.post(
    '/resend-verification',
    requireAuth,
    ...resendLimits.map((limits) => userRateLimit(limits, { message: 'You asked for a new link a moment ago. Check your inbox, or try again later.' })),
    controller.resendVerification
  )

  return router
}
