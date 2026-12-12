import { randomBytes } from 'node:crypto'
import { db } from '../db/database.js'
import type { DigestSave } from '../types.js'

// The saves the digest suggests (#134). They are the chat's pending actions
// (`agent_pending_actions`, apps/agent/codehired_agent/pending.py): the digest only stores the
// exact POST /me/applications body, and nothing is saved until the user confirms it in CodeHired
// with POST /agent/actions/:id/confirm, signed in. A chat's action belongs to one session; the
// digest's belong to the user, so this `session_key` marks them (it can't be a session's, which is
// a sha256 in hex), and the agent checks the signed-in user's id instead.
export const DIGEST_SESSION_KEY = 'digest'
// Long enough to act on a weekly digest
export const DIGEST_SAVE_TTL_SECONDS = 7 * 24 * 60 * 60
// The agent's PendingActionStore drops an action this long after it expired or was confirmed
const FORGET_AFTER_SECONDS = 60 * 60

export interface SuggestedJob {
  id: string
  title: string
  company: string
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const seconds = (date: Date) => date.getTime() / 1000

// What the user is asked to confirm, worded as the chat's save_application words it
// (tools/applications.py summarize_save). Title and company come from a posting: one line each.
export const saveSummary = ({ title, company }: Pick<SuggestedJob, 'title' | 'company'>) =>
  `Save "${oneLine(title)}" at ${oneLine(company)} as saved`

export class DigestSaveModel {
  // A pending save for each job the user doesn't track yet and wasn't already asked about. Returns
  // how many were made.
  static async suggest (userId: number, jobs: readonly SuggestedJob[], now: Date) {
    if (jobs.length === 0) return 0
    await DigestSaveModel.forgetOld(now)
    const expiresAt = seconds(now) + DIGEST_SAVE_TTL_SECONDS
    const results = await db.batch(jobs.map((job) => ({
      sql: `
        INSERT INTO agent_pending_actions (id, session_key, user_id, application, summary, expires_at)
        SELECT @id, @key, @userId, @application, @summary, @expiresAt
        WHERE NOT EXISTS (SELECT 1 FROM applications WHERE user_id = @userId AND job_id = @jobId)
          AND NOT EXISTS (
            SELECT 1 FROM agent_pending_actions
            WHERE session_key = @key AND user_id = @userId AND used_at IS NULL AND expires_at > @now
              AND json_extract(application, '$.job_id') = @jobId
          )
      `,
      args: {
        // 128 random bits, as the agent makes them: an id can't be guessed
        id: randomBytes(16).toString('base64url'),
        key: DIGEST_SESSION_KEY,
        userId,
        jobId: job.id,
        // NewApplication's JSON (api_client.py), which the confirm sends as it is
        application: JSON.stringify({ job_id: job.id, status: 'saved', notes: '' }),
        summary: saveSummary(job),
        expiresAt,
        now: seconds(now)
      }
    })), 'write')
    return results.reduce((made, { rowsAffected }) => made + rowsAffected, 0)
  }

  // The user's suggested saves still waiting for them, newest first. A job they track by now (they
  // saved it another way) or that left CodeHired is left out.
  static async pending (userId: number, now: Date): Promise<DigestSave[]> {
    const { rows } = await db.execute({
      sql: `
        SELECT a.id, a.summary, a.expires_at, j.id AS job_id, j.title, COALESCE(c.name, j.company) AS company
        FROM agent_pending_actions a
        JOIN jobs j ON j.id = json_extract(a.application, '$.job_id')
        LEFT JOIN companies c ON c.id = j.company_id
        WHERE a.session_key = ? AND a.user_id = ? AND a.used_at IS NULL AND a.expires_at > ?
          AND NOT EXISTS (SELECT 1 FROM applications p WHERE p.user_id = a.user_id AND p.job_id = j.id)
        ORDER BY a.expires_at DESC, a.id
      `,
      args: [DIGEST_SESSION_KEY, userId, seconds(now)]
    })
    return rows.map((row) => ({
      id: String(row.id),
      jobId: String(row.job_id),
      title: String(row.title),
      company: String(row.company),
      summary: String(row.summary),
      expiresAt: new Date(Number(row.expires_at) * 1000).toISOString().slice(0, 19) + 'Z'
    }))
  }

  // The user turns a suggestion down: false when they have no such pending save
  static async dismiss (userId: number, id: string) {
    const { rowsAffected } = await db.execute({
      sql: 'DELETE FROM agent_pending_actions WHERE id = ? AND session_key = ? AND user_id = ? AND used_at IS NULL',
      args: [id, DIGEST_SESSION_KEY, userId]
    })
    return rowsAffected > 0
  }

  // As the agent's store does: an expired or confirmed action is kept an hour, then dropped
  private static async forgetOld (now: Date) {
    await db.execute({
      sql: `DELETE FROM agent_pending_actions
            WHERE expires_at + @forget <= @now OR (used_at IS NOT NULL AND used_at + @forget <= @now)`,
      args: { forget: FORGET_AFTER_SECONDS, now: seconds(now) }
    })
  }
}
