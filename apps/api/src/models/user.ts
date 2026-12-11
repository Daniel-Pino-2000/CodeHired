import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import type { User, UserRole } from '../types.js'

const USER_COLUMNS = 'id, email, name, role, created_at'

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
  'resume_facts',
  'agent_user_chats'
] as const

function toUser (row: Row): User {
  return {
    id: Number(row.id),
    email: String(row.email),
    name: String(row.name),
    role: row.role as UserRole,
    createdAt: String(row.created_at)
  }
}

export class UserModel {
  // Null when the email is taken. `email` must already be normalized (trimmed, lowercase).
  static async create ({ email, name, passwordHash }: { email: string, name: string, passwordHash: string }): Promise<User | null> {
    const { rows } = await db.execute({
      sql: `
        INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)
        ON CONFLICT (email) DO NOTHING
        RETURNING ${USER_COLUMNS}
      `,
      args: [email, name, passwordHash]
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
  // `sessionKey` (sha256 of the session token) removes the agent's pending saves for this session;
  // other sessions' expire within 10 minutes.
  static async delete (userId: number, { sessionKey }: { sessionKey?: string } = {}) {
    await db.batch([
      ...USER_TABLES.map((table) => ({ sql: `DELETE FROM ${table} WHERE user_id = ?`, args: [userId] })),
      ...(sessionKey ? [{ sql: 'DELETE FROM agent_pending_actions WHERE session_key = ?', args: [sessionKey] }] : []),
      { sql: 'DELETE FROM users WHERE id = ?', args: [userId] }
    ], 'write')
  }
}
