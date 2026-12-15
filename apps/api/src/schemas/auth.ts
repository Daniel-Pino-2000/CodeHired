import { z } from 'zod'
import { isDisposableEmail } from '../utils/email-domain.js'

// Trimmed and lowercased before it is checked, so `Ana@Example.com ` and `ana@example.com` are
// the same account
const email = z.string().trim().toLowerCase().pipe(z.email().max(254))

// The upper bound keeps a huge password from tying up the server while it is hashed
const MAX_PASSWORD = 128

export const DISPOSABLE_EMAIL_MESSAGE = "Use a permanent email address. Temporary inboxes can't get job alerts."

export const registerSchema = z.object({
  // A new account can't use a throwaway inbox (#182); signing in with one made before still works
  email: email.refine((value) => !isDisposableEmail(value), DISPOSABLE_EMAIL_MESSAGE),
  password: z.string().min(8, 'Use at least 8 characters').max(MAX_PASSWORD),
  name: z.string().trim().min(1).max(100)
})

export const loginSchema = z.object({
  email,
  password: z.string().min(1).max(MAX_PASSWORD)
})

// POST /auth/verify-email: the token from the link, 32 random bytes in base64url
export const verifyEmailSchema = z.object({
  token: z.string().trim().min(1).max(100)
})

// DELETE /me: the current password, typed again
export const deleteAccountSchema = z.object({
  password: z.string().min(1).max(MAX_PASSWORD)
})
