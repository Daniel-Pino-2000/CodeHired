import type { Request, Response } from 'express'
import { z } from 'zod'
import { CONFIG } from '../config.js'
import { currentUser } from '../middlewares/auth.js'
import { EmailVerificationModel } from '../models/email-verification.js'
import { UserModel, VERIFY_GRACE_DAYS } from '../models/user.js'
import { loginSchema, registerSchema, verifyEmailSchema } from '../schemas/auth.js'
import type { ApiErrorBody, User } from '../types.js'
import { toIsoSeconds } from '../utils/dates.js'
import { isGmail } from '../utils/email-domain.js'
import { hashPassword, verifyNothing, verifyPassword } from '../utils/password.js'
import { readSessionCookie, sessionCookieOptions, signSession } from '../utils/session.js'
import { sendVerificationEmail, type VerificationMail } from '../verification/send.js'

async function startSession (res: Response, user: User) {
  res.cookie(CONFIG.SESSION_COOKIE, await signSession(user), {
    ...sessionCookieOptions(),
    maxAge: CONFIG.SESSION_DAYS * 24 * 60 * 60 * 1000
  })
}

export const endSession = (res: Response) => res.clearCookie(CONFIG.SESSION_COOKIE, sessionCookieOptions())

// The error never echoes the input: Zod's field errors name the problem, not the value
function invalidBody (res: Response, error: z.ZodError) {
  return res.status(400).json({
    error: 'Invalid request body',
    details: z.flattenError(error).fieldErrors
  })
}

const VERIFY_ERRORS = {
  expired: { error: 'This link has expired. Send a new one to verify your email.', code: 'token_expired' },
  invalid: { error: "This link isn't valid or was already used. Send a new one if your email isn't verified yet.", code: 'token_invalid' }
} satisfies Record<string, ApiErrorBody>

// Never logs the address or the token: the user's id and the provider's message only
const logSendFailure = (userId: number, error: unknown) =>
  console.error(`Verification email for user ${userId} failed: ${error instanceof Error ? error.message : String(error)}`)

// `verification` sends the links (#182); null when this server can't email: new accounts then get
// a grace period, as existing ones did, instead of waiting for a link that never comes.
export function createAuthController (verification: VerificationMail | null) {
  return {
    async register (req: Request, res: Response) {
      const result = registerSchema.safeParse(req.body)
      if (!result.success) return invalidBody(res, result.error)

      const { email, name, password } = result.data
      const verifyBy = verification ? null : toIsoSeconds(new Date(Date.now() + VERIFY_GRACE_DAYS * 24 * 60 * 60 * 1000))
      const user = await UserModel.create({ email, name, passwordHash: await hashPassword(password), verifyBy })
      if (!user) {
        // Another address of the same Gmail inbox counts as taken too: say why
        const error = isGmail(email)
          ? 'An account already uses this Gmail inbox. Gmail ignores dots and anything after + in an address, so those count as the same email.'
          : 'An account with this email already exists'
        return res.status(409).json({ error })
      }

      // Signed in either way, so the first visit isn't held up. A link that couldn't go out (the
      // day's email budget, a provider error) can be sent again from the banner.
      if (verification) {
        try {
          await sendVerificationEmail(verification, user)
        } catch (error) {
          logSendFailure(user.id, error)
        }
      }

      await startSession(res, user)
      return res.status(201).json({ user })
    },

    // The /verify-email page POSTs the link's token: a GET would let mail scanners that open
    // links use it up, and would put the token in access logs. Needs no session: the link may be
    // opened on another device.
    async verifyEmail (req: Request, res: Response) {
      const result = verifyEmailSchema.safeParse(req.body)
      if (!result.success) return res.status(400).json(VERIFY_ERRORS.invalid)

      const outcome = await EmailVerificationModel.consume(result.data.token)
      if (outcome !== 'verified') return res.status(400).json(VERIFY_ERRORS[outcome])
      return res.sendStatus(204)
    },

    // A new link for the signed-in user (behind requireAuth and the per-user rate limits)
    async resendVerification (req: Request, res: Response) {
      const user = req.user!
      if (user.emailVerified) return res.status(409).json({ error: 'Your email is already verified' })
      if (!verification) {
        return res.status(503).json({ error: "This server can't send emails yet. Try again later." })
      }

      try {
        const sent = await sendVerificationEmail(verification, user)
        if (sent === 'limit') {
          return res.status(503).json({ error: "CodeHired has sent all the emails it can today. Try again tomorrow." })
        }
      } catch (error) {
        logSendFailure(user.id, error)
        return res.status(502).json({ error: "The email couldn't be sent. Try again in a few minutes." })
      }
      return res.sendStatus(204)
    },

    login: AuthController.login,
    logout: AuthController.logout,
    me: AuthController.me
  }
}

export class AuthController {

  static async login (req: Request, res: Response) {
    const result = loginSchema.safeParse(req.body)
    if (!result.success) return invalidBody(res, result.error)

    const { email, password } = result.data
    const credentials = await UserModel.getCredentials(email)
    const valid = credentials
      ? await verifyPassword(credentials.passwordHash, password)
      : await verifyNothing(password)

    // The same answer for an unknown email and a wrong password
    if (!credentials || !valid) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }

    await startSession(res, credentials.user)
    return res.json({ user: credentials.user })
  }

  // Sessions are stateless tokens: logging out removes the cookie from the browser
  static logout (_req: Request, res: Response) {
    endSession(res)
    return res.sendStatus(204)
  }

  // Signed out is an answer, not an error: `{ user: null }` with a 200, so a visitor's page load
  // logs no failed request. A cookie that no longer holds a valid session is removed.
  static async me (req: Request, res: Response) {
    const user = await currentUser(req)
    if (!user && readSessionCookie(req) !== undefined) endSession(res)
    return res.json({ user })
  }
}
