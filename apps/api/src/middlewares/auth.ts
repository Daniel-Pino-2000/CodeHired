import type { NextFunction, Request, Response } from 'express'
import { CONFIG } from '../config.js'
import { UserModel } from '../models/user.js'
import type { User } from '../types.js'
import { readSessionCookie, verifySession } from '../utils/session.js'
import { ipRateLimit, type RateLimitOptions } from './rate-limit.js'

declare global {
  namespace Express {
    interface Request {
      // Set by requireAuth
      user?: User
    }
  }
}

// The signed-in user, or null. A valid token for a deleted account counts as no session, also once
// a new account has been given the deleted one's id.
export async function currentUser (req: Request): Promise<User | null> {
  const session = await verifySession(readSessionCookie(req))
  if (!session) return null
  const user = await UserModel.getById(session.userId)
  return user && user.createdAt === session.createdAt ? user : null
}

// For every route that needs a signed-in user (all of /me/*): 401 without a valid session
export async function requireAuth (req: Request, res: Response, next: NextFunction) {
  const user = await currentUser(req)
  if (!user) {
    return res.status(401).json({ error: 'Sign in to continue' })
  }
  req.user = user
  next()
}

export type { RateLimitOptions }

// Slows down password guessing
export function authRateLimit (options: RateLimitOptions = CONFIG.AUTH_RATE_LIMIT, { skipSuccessfulRequests = false } = {}) {
  return ipRateLimit(options, { message: 'Too many attempts, try again later', skipSuccessfulRequests })
}
