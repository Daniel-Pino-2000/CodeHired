import { randomBytes } from 'node:crypto'
import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import { MAX_SAVED_SEARCHES } from '../schemas/saved-search.js'
import type { SavedSearchInput } from '../schemas/saved-search.js'
import type { AlertFrequency, SavedSearch } from '../types.js'
import { toIsoSeconds } from '../utils/dates.js'
import { canUseVerifiedFeaturesSql } from './user.js'

function toSavedSearch (row: Row): SavedSearch {
  return {
    id: Number(row.id),
    filters: JSON.parse(String(row.filters)) as Record<string, string>,
    frequency: row.frequency as AlertFrequency,
    createdAt: String(row.created_at),
    lastCheckedAt: String(row.last_checked_at)
  }
}

// A saved search with what its alert email needs
export interface DueSearch extends SavedSearch {
  userId: number
  email: string
  name: string
  unsubscribeToken: string
}

export type CreateResult =
  | { status: 'created' | 'exists', search: SavedSearch }
  | { status: 'limit' }

// The signed-in user's saved searches (job alerts, #22)
export class SavedSearchModel {
  static async getAll (userId: number): Promise<SavedSearch[]> {
    const { rows } = await db.execute({
      sql: 'SELECT * FROM saved_searches WHERE user_id = ? ORDER BY created_at DESC, id DESC',
      args: [userId]
    })
    return rows.map(toSavedSearch)
  }

  // Saving the same filters again keeps the one alert and takes the new frequency. New jobs are
  // the ones first seen from now on.
  static async create (userId: number, { filters, frequency }: SavedSearchInput): Promise<CreateResult> {
    const json = JSON.stringify(filters)
    const { rows: existing } = await db.execute({
      sql: 'UPDATE saved_searches SET frequency = ? WHERE user_id = ? AND filters = ? RETURNING *',
      args: [frequency, userId, json]
    })
    if (existing.length > 0) return { status: 'exists', search: toSavedSearch(existing[0]) }

    const { rows: [count] } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM saved_searches WHERE user_id = ?', args: [userId] })
    if (Number(count.n) >= MAX_SAVED_SEARCHES) return { status: 'limit' }

    const { rows } = await db.execute({
      sql: `
        INSERT INTO saved_searches (user_id, filters, frequency, unsubscribe_token)
        VALUES (?, ?, ?, ?)
        RETURNING *
      `,
      args: [userId, json, frequency, randomBytes(24).toString('base64url')]
    })
    return { status: 'created', search: toSavedSearch(rows[0]) }
  }

  // False when the user has no such search
  static async remove (userId: number, id: number): Promise<boolean> {
    const { rowsAffected } = await db.execute({ sql: 'DELETE FROM saved_searches WHERE user_id = ? AND id = ?', args: [userId, id] })
    return rowsAffected > 0
  }

  // From an email's unsubscribe link, without signing in. False for an unknown token.
  static async unsubscribe (token: string): Promise<boolean> {
    const { rowsAffected } = await db.execute({ sql: 'DELETE FROM saved_searches WHERE unsubscribe_token = ?', args: [token] })
    return rowsAffected > 0
  }

  // Searches whose next email is due at `now`: a day (or a week) since they were last checked.
  // An hour of slack, so a run that starts a little early on the next day still counts. Only for
  // verified users, or those still in their grace period (#182): the others' alerts wait, and
  // their first email after verifying lists what they missed.
  static async due (now: Date): Promise<DueSearch[]> {
    const before = (hours: number) => toIsoSeconds(new Date(now.getTime() - (hours - 1) * 60 * 60 * 1000))
    const { rows } = await db.execute({
      sql: `
        SELECT saved_searches.*, users.email, users.name
        FROM saved_searches JOIN users ON users.id = saved_searches.user_id
        WHERE ((frequency = 'daily' AND last_checked_at <= ?) OR (frequency = 'weekly' AND last_checked_at <= ?))
          AND ${canUseVerifiedFeaturesSql('users', '?')}
        ORDER BY saved_searches.last_checked_at, saved_searches.id
      `,
      args: [before(24), before(7 * 24), toIsoSeconds(now)]
    })
    return rows.map((row) => ({
      ...toSavedSearch(row),
      userId: Number(row.user_id),
      email: String(row.email),
      name: String(row.name),
      unsubscribeToken: String(row.unsubscribe_token)
    }))
  }

  static async markChecked (id: number, at: string) {
    await db.execute({ sql: 'UPDATE saved_searches SET last_checked_at = ? WHERE id = ?', args: [at, id] })
  }
}
