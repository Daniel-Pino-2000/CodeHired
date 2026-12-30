import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import type { User, UserRole } from '../types.js'
import { toIsoSeconds } from '../utils/dates.js'
import { emailKey } from '../utils/email-domain.js'

const USER_COLUMNS = 'id, email, name, role, created_at, email_verified_at, verify_by'

// How long an account may go unverified and keep alerts, the digest and AI features, when it has
// a grace period at all: accounts made before verification existed (migration 024), and accounts
// made while the server couldn't email a link
export const VERIFY_GRACE_DAYS = 14

// SQL: the user (`alias`) may get emails and use AI features at the time in `param`, an ISO string
// like the stored ones: verified, or still in a grace period (#182)
export const canUseVerifiedFeaturesSql = (alias: string, param: string) =>
  `(${alias}.email_verified_at IS NOT NULL OR ${alias}.verify_by > ${param})`

// Every table with a `user_id` column, children before `users`. A migration that adds one must add
// it here: a test compares this list with the database's tables. `resumes` is emptied by
// removeResumeFiles first, together with its files; it is listed for the rare account whose row
// appeared in between.
export const USER_TABLES = [
  'saved_jobs',
  'applications',
  'profiles',
  'saved_searches',
  'resumes',
  'resume_structures',
  'resume_embeddings',
  'resume_facts',
  'pasted_postings',
  'agent_user_chats',
  'agent_pending_actions',
  'digest_subscriptions',
  'digests',
  'email_verification_tokens'
] as const

// `verificationRequired` is worked out at read time, so a grace period ends on its own
function toUser (row: Row, now = new Date()): User {
  const emailVerified = row.email_verified_at !== null
  const verifyBy = row.verify_by === null ? null : String(row.verify_by)
  return {
    id: Number(row.id),
    email: String(row.email),
    name: String(row.name),
    role: row.role as UserRole,
    createdAt: String(row.created_at),
    emailVerified,
    verifyBy,
    verificationRequired: !emailVerified && (verifyBy === null || verifyBy <= toIsoSeconds(now))
  }
}

export class UserModel {
  // Null when the email is taken, or another address of the same Gmail inbox is (`emailKey`).
  // `email` must already be normalized (trimmed, lowercase). `verifyBy` gives the new account a
  // grace period (when no verification email can be sent). One statement, so two sign-ups at once
  // can't both get the same inbox.
  static async create ({ email, name, passwordHash, verifyBy = null }: { email: string, name: string, passwordHash: string, verifyBy?: string | null }): Promise<User | null> {
    const key = emailKey(email)
    const { rows } = await db.execute({
      sql: `
        INSERT INTO users (email, email_key, name, password_hash, verify_by)
        SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE email_key = ?)
        ON CONFLICT (email) DO NOTHING
        RETURNING ${USER_COLUMNS}
      `,
      args: [email, key, name, passwordHash, verifyBy, key]
    })
    return rows.length > 0 ? toUser(rows[0]) : null
  }

  static async getById (id: number): Promise<User | null> {
    const { rows } = await db.execute({ sql: `SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, args: [id] })
    return rows.length > 0 ? toUser(rows[0]) : null
  }

  // The only read that returns the hash, for checking a password at login
  static async getCredentials (email: string): Promise<{ user: User, passwordHash: string } | null> {
    const { rows } = await db.execute({
      sql: `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = ?`,
      args: [email]
    })
    if (rows.length === 0) return null
    return { user: toUser(rows[0]), passwordHash: String(rows[0].password_hash) }
  }

  // Deletes the account and every row that belongs to it, in one transaction (a libSQL batch: never
  // `transaction()`, which local and in-memory databases don't support). Each table is emptied by
  // `user_id` rather than left to ON DELETE CASCADE, which SQLite only honors with foreign keys on.
  static async delete (userId: number) {
    // A table whose migration has not run here yet holds nothing, and must not stop the rest
    const { rows } = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
    const existing = new Set(rows.map((row) => String(row.name)))
    await db.batch([
      ...USER_TABLES.filter((table) => existing.has(table)).map((table) => ({ sql: `DELETE FROM ${table} WHERE user_id = ?`, args: [userId] })),
      { sql: 'DELETE FROM users WHERE id = ?', args: [userId] }
    ], 'write')
  }
}
