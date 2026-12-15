import { rateLimit } from 'express-rate-limit'

export interface RateLimitOptions {
  limit: number
  windowMs: number
}

// Requests per IP and window, answered with `429 { error: message }` past the limit. Counts live
// in memory, so each server instance counts on its own: enough on a free tier without another
// service.
export function ipRateLimit ({ limit, windowMs }: RateLimitOptions, { message, skipSuccessfulRequests = false }: { message: string, skipSuccessfulRequests?: boolean }) {
  return rateLimit({
    limit,
    windowMs,
    skipSuccessfulRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res, _next, options) => {
      res.status(options.statusCode).json({ error: message })
    }
  })
}

// The same per signed-in user, after requireAuth: counted by account, whatever the address
export function userRateLimit ({ limit, windowMs }: RateLimitOptions, { message }: { message: string }) {
  return rateLimit({
    limit,
    windowMs,
    keyGenerator: (req) => `user:${req.user!.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res, _next, options) => {
      res.status(options.statusCode).json({ error: message })
    }
  })
}
