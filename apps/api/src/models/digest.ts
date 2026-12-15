import { randomBytes } from 'node:crypto'
import { db } from '../db/database.js'
import type { AlertFrequency, DigestFrequency } from '../types.js'
import { canUseVerifiedFeaturesSql } from './user.js'

const HOUR_MS = 60 * 60 * 1000
// How long after the last digest the next one is due. The job runs every 6 hours, so a day's
// digest sent a few minutes later than yesterday's still goes out that day
export const DUE_AFTER_HOURS: Record<AlertFrequency, number> = { daily: 20, weekly: 7 * 24 - 4 }

export interface DueSubscription {
  userId: number
  email: string
  name: string
  frequency: AlertFrequency
  unsubscribeToken: string
  lastSentAt: string
}

export interface PendingDigest {
  id: number
  userId: number
  email: string
  name: string
  unsubscribeToken: string
  day: string
  since: string
  until: string
  jobIds: string[]
  total: number
}

const iso = (date: Date) => date.toISOString().slice(0, 19) + 'Z'
export const utcDay = (date: Date) => date.toISOString().slice(0, 10)

// Who gets the digest email, and the digests made for them (#134)
export class DigestModel {
  static async frequency (userId: number): Promise<DigestFrequency> {
    const { rows } = await db.execute({ sql: 'SELECT frequency FROM digest_subscriptions WHERE user_id = ?', args: [userId] })
    return rows.length > 0 ? rows[0].frequency as AlertFrequency : 'off'
  }

  // 'off' removes the subscription. Changing the frequency keeps the cursor; a new subscription
  // lists the jobs first seen from now on.
  static async setFrequency (userId: number, frequency: DigestFrequency) {
    if (frequency === 'off') {
      await db.execute({ sql: 'DELETE FROM digest_subscriptions WHERE user_id = ?', args: [userId] })
      return
    }
    await db.execute({
      sql: `
        INSERT INTO digest_subscriptions (user_id, frequency, unsubscribe_token) VALUES (?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET frequency = excluded.frequency
      `,
      args: [userId, frequency, randomBytes(24).toString('base64url')]
    })
  }

  // The link in a digest email: true when it turned a subscription off
  static async unsubscribe (token: string) {
    const { rowsAffected } = await db.execute({ sql: 'DELETE FROM digest_subscriptions WHERE unsubscribe_token = ?', args: [token] })
    return rowsAffected > 0
  }

  // Subscriptions whose next digest is due and that have none for today yet, of verified users
  // or those still in their grace period (#182): no digest is prepared, read or sent for the others
  static async due (now: Date): Promise<DueSubscription[]> {
    const { rows } = await db.execute({
      sql: `
        SELECT s.user_id, s.frequency, s.unsubscribe_token, s.last_sent_at, u.email, u.name
        FROM digest_subscriptions s JOIN users u ON u.id = s.user_id
        WHERE s.last_sent_at <= CASE s.frequency WHEN 'daily' THEN @dailyBefore ELSE @weeklyBefore END
          AND NOT EXISTS (SELECT 1 FROM digests d WHERE d.user_id = s.user_id AND d.day = @today)
          AND ${canUseVerifiedFeaturesSql('u', '@now')}
        ORDER BY s.user_id
      `,
      args: {
        dailyBefore: iso(new Date(now.getTime() - DUE_AFTER_HOURS.daily * HOUR_MS)),
        weeklyBefore: iso(new Date(now.getTime() - DUE_AFTER_HOURS.weekly * HOUR_MS)),
        today: utcDay(now),
        now: iso(now)
      }
    })
    return rows.map((row) => ({
      userId: Number(row.user_id),
      email: String(row.email),
      name: String(row.name),
      frequency: row.frequency as AlertFrequency,
      unsubscribeToken: String(row.unsubscribe_token),
      lastSentAt: String(row.last_sent_at)
    }))
  }

  // Today's pending digest for the user, once: its id, or null when one exists already (a rerun)
  static async create (digest: { userId: number, day: string, since: string, until: string, jobIds: readonly string[], total: number }) {
    const { rows } = await db.execute({
      sql: `
        INSERT INTO digests (user_id, day, since, until, job_ids, total, status)
        VALUES (?, ?, ?, ?, ?, ?, 'pending')
        ON CONFLICT (user_id, day) DO NOTHING
        RETURNING id
      `,
      args: [digest.userId, digest.day, digest.since, digest.until, JSON.stringify(digest.jobIds), digest.total]
    })
    return rows.length > 0 ? Number(rows[0].id) : null
  }

  // A pending digest of an earlier day was never sent: its jobs go into the next one, which starts
  // from the same cursor
  static async expireBefore (day: string) {
    const { rowsAffected } = await db.execute({ sql: "UPDATE digests SET status = 'expired' WHERE status = 'pending' AND day < ?", args: [day] })
    return rowsAffected
  }

  // Today's digests waiting to be sent, of users still subscribed
  static async pending (day: string): Promise<PendingDigest[]> {
    const { rows } = await db.execute({
      sql: `
        SELECT d.id, d.user_id, d.day, d.since, d.until, d.job_ids, d.total, s.unsubscribe_token, u.email, u.name
        FROM digests d
        JOIN digest_subscriptions s ON s.user_id = d.user_id
        JOIN users u ON u.id = d.user_id
        WHERE d.status = 'pending' AND d.day = ?
        ORDER BY d.id
      `,
      args: [day]
    })
    return rows.map((row) => ({
      id: Number(row.id),
      userId: Number(row.user_id),
      email: String(row.email),
      name: String(row.name),
      unsubscribeToken: String(row.unsubscribe_token),
      day: String(row.day),
      since: String(row.since),
      until: String(row.until),
      jobIds: JSON.parse(String(row.job_ids)) as string[],
      total: Number(row.total)
    }))
  }

  // Sent, or nothing worth sending: the digest is done and the next one starts at its `until`
  static async finish (id: number, userId: number, until: string, status: 'sent' | 'empty', now: Date) {
    await db.batch([
      { sql: 'UPDATE digests SET status = ?, sent_at = ? WHERE id = ?', args: [status, status === 'sent' ? iso(now) : null, id] },
      { sql: 'UPDATE digest_subscriptions SET last_sent_at = ? WHERE user_id = ? AND last_sent_at < ?', args: [until, userId, until] }
    ], 'write')
  }
}
