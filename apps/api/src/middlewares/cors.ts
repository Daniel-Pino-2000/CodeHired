import type { NextFunction, Request, Response } from 'express'
import { CONFIG } from '../config.js'

// How long a browser may cache a preflight answer (seconds). Browsers cap it (Chrome at 2 hours).
const PREFLIGHT_MAX_AGE_SECONDS = 600

// Minimal CORS: only origins listed in CORS_ORIGINS can call the API from a browser.
// The web app sends the session cookie (credentials: 'include'), so allowed origins also get
// Access-Control-Allow-Credentials. The origin is always echoed back, never '*', which browsers
// reject together with credentials; a literal '*' in CORS_ORIGINS matches no origin.
export function cors ({ allowedOrigins = CONFIG.CORS_ORIGINS as readonly string[] } = {}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.header('origin')
    const allowed = origin !== undefined && allowedOrigins.includes(origin)

    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Credentials', 'true')
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    }

    if (req.method === 'OPTIONS') {
      if (allowed) {
        res.setHeader('Access-Control-Max-Age', String(PREFLIGHT_MAX_AGE_SECONDS))
      }
      return res.sendStatus(204)
    }

    next()
  }
}
