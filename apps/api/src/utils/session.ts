import type { CookieOptions, Request } from 'express'
import { jwtVerify, SignJWT } from 'jose'
import { CONFIG } from '../config.js'

const ISSUER = 'codehired'
const ALGORITHM = 'HS256'

function secretKey () {
  if (!CONFIG.JWT_SECRET) throw new Error('JWT_SECRET is not set')
  return new TextEncoder().encode(CONFIG.JWT_SECRET)
}

// The account a session belongs to: its id, and when it was created. SQLite gives a new user the
// highest id + 1, so once an account is deleted (DELETE /me) the next sign-up can get its id: the
// creation time tells the two apart, so a token of the deleted account never opens the new one.
export interface SessionClaims {
  userId: number
  createdAt: string
}

// A session is a signed JWT whose subject is the user's id, valid for SESSION_DAYS
export async function signSession ({ id, createdAt }: { id: number, createdAt: string }) {
  return await new SignJWT({ ca: createdAt })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(String(id))
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${CONFIG.SESSION_DAYS}d`)
    .sign(secretKey())
}

// The account of a valid session; null when the token is missing, expired, forged or malformed.
// Tokens signed before #152 carry no creation time and count as no session: signing in again
// issues a new one.
export async function verifySession (token: string | undefined): Promise<SessionClaims | null> {
  if (!token) return null
  const key = secretKey()
  try {
    const { payload } = await jwtVerify(token, key, { issuer: ISSUER, algorithms: [ALGORITHM] })
    const userId = Number(payload.sub)
    if (!Number.isSafeInteger(userId) || userId <= 0 || typeof payload.ca !== 'string') return null
    return { userId, createdAt: payload.ca }
  } catch {
    return null
  }
}

// httpOnly so page scripts never see the token, sameSite=lax so other sites cannot send it with
// their POSTs. Secure everywhere but local development, where the API runs on plain http.
export function sessionCookieOptions ({ isDevelopment = CONFIG.IS_DEVELOPMENT } = {}): CookieOptions {
  return { httpOnly: true, secure: !isDevelopment, sameSite: 'lax', path: '/' }
}

// The session cookie of a request. Parsed by hand: it is the only cookie the API reads.
export function readSessionCookie (req: Request) {
  const header = req.header('cookie')
  if (!header) return undefined
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== CONFIG.SESSION_COOKIE) continue
    const value = part.slice(separator + 1).trim()
    try {
      return decodeURIComponent(value)
    } catch {
      return undefined
    }
  }
  return undefined
}
