import { createHash, randomBytes } from 'node:crypto'
import { db } from '../db/database.js'
import { toIsoSeconds } from '../utils/dates.js'

// Verification links (#182): a token of 32 random bytes goes in the emailed link, and only its
// SHA-256 hash is stored. A token works once and expires after a day.
export const TOKEN_HOURS = 24

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export type VerifyResult = 'verified' | 'expired' | 'invalid'

// A user who should get the one-time verification email (`pnpm verification-emails`)
export interface LaunchRecipient {
  id: number
  email: string
  name: string
  verifyBy: string
}

export class EmailVerificationModel {
  // A new token for the user, replacing any earlier ones, so only the newest link works
  static async issue (userId: number, now = new Date()) {
    const token = randomBytes(32).toString('base64url')
    await db.batch([
      { sql: 'DELETE FROM email_verification_tokens WHERE user_id = ?', args: [userId] },
      {
        sql: 'INSERT INTO email_verification_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
        args: [userId, hashToken(token), toIsoSeconds(new Date(now.getTime() + TOKEN_HOURS * 60 * 60 * 1000))]
      }
    ], 'write')
    return token
  }

  // The email with the token went out
  static async markSent (userId: number, now = new Date()) {
    await db.execute({ sql: 'UPDATE users SET verification_sent_at = ? WHERE id = ?', args: [toIsoSeconds(now), userId] })
  }

  // Uses the token up, whatever the outcome: one DELETE takes it, so two requests with the same
  // link can't both count. A valid one verifies its user and removes the user's other tokens.
  static async consume (token: string, now = new Date()): Promise<VerifyResult> {
    const { rows } = await db.execute({
      sql: 'DELETE FROM email_verification_tokens WHERE token_hash = ? RETURNING user_id, expires_at',
      args: [hashToken(token)]
    })
    if (rows.length === 0) return 'invalid'
    if (String(rows[0].expires_at) <= toIsoSeconds(now)) return 'expired'

    const userId = Number(rows[0].user_id)
    await db.batch([
      {
        sql: 'UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?',
        args: [toIsoSeconds(now), userId]
      },
      { sql: 'DELETE FROM email_verification_tokens WHERE user_id = ?', args: [userId] }
    ], 'write')
    return 'verified'
  }

  // Unverified accounts in a grace period that were never sent a link, oldest first
  static async launchRecipients (limit: number): Promise<LaunchRecipient[]> {
    if (limit <= 0) return []
    const { rows } = await db.execute({
      sql: `
        SELECT id, email, name, verify_by FROM users
        WHERE email_verified_at IS NULL AND verify_by IS NOT NULL AND verification_sent_at IS NULL
        ORDER BY id
        LIMIT ?
      `,
      args: [limit]
    })
    return rows.map((row) => ({
      id: Number(row.id),
      email: String(row.email),
      name: String(row.name),
      verifyBy: String(row.verify_by)
    }))
  }

  static async countLaunchRecipients () {
    const { rows } = await db.execute(`
      SELECT COUNT(*) AS n FROM users
      WHERE email_verified_at IS NULL AND verify_by IS NOT NULL AND verification_sent_at IS NULL
    `)
    return Number(rows[0].n)
  }
}
