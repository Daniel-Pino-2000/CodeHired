import { db } from '../db/database.js'
import type { FeedbackOutcomeDay, FeedbackPart, FeedbackRatingDay, FeedbackReason, FeedbackStats } from '../types.js'

// The agent's feedback rows (migration 028, written by apps/agent/codehired_agent/feedback.py):
// how users treat the suggestions, as names and numbers only. This only reads them, for the
// admin page (#234).

const DAY = "strftime('%Y-%m-%d', at, 'unixepoch')"
const PARTS = new Set<string>(['replace', 'add', 'skills', 'paragraph', 'letter'])

export class FeedbackModel {
  // From `since` (Unix seconds) on
  static async stats (since: number): Promise<FeedbackStats> {
    const outcomeRows = await db.execute({
      sql: `SELECT ${DAY} AS day, feature, prompt_version, part,
              SUM(outcome = 'kept') AS kept, SUM(outcome = 'edited') AS edited,
              SUM(outcome = 'rejected') AS rejected, SUM(outcome = 'regenerated') AS regenerated,
              SUM(CASE WHEN outcome = 'edited' THEN COALESCE(edit_distance, 0) ELSE 0 END) AS edit_distance
            FROM agent_feedback WHERE at >= ? AND part != 'result'
            GROUP BY day, feature, prompt_version, part ORDER BY day, feature, prompt_version, part`,
      args: [since]
    })
    const outcomes: FeedbackOutcomeDay[] = outcomeRows.rows
      .filter((row) => PARTS.has(String(row.part)))
      .map((row) => ({
        day: String(row.day),
        feature: String(row.feature),
        promptVersion: String(row.prompt_version),
        part: String(row.part) as FeedbackPart,
        kept: Number(row.kept ?? 0),
        edited: Number(row.edited ?? 0),
        rejected: Number(row.rejected ?? 0),
        regenerated: Number(row.regenerated ?? 0),
        editDistance: Number(row.edit_distance ?? 0)
      }))

    const ratingRows = await db.execute({
      sql: `SELECT ${DAY} AS day, feature, prompt_version,
              SUM(outcome = 'up') AS up, SUM(outcome = 'down') AS down,
              SUM(reason = 'invented') AS invented, SUM(reason = 'generic') AS generic,
              SUM(reason = 'tone') AS tone
            FROM agent_feedback WHERE at >= ? AND part = 'result'
            GROUP BY day, feature, prompt_version ORDER BY day, feature, prompt_version`,
      args: [since]
    })
    const ratings: FeedbackRatingDay[] = ratingRows.rows.map((row) => ({
      day: String(row.day),
      feature: String(row.feature),
      promptVersion: String(row.prompt_version),
      up: Number(row.up ?? 0),
      down: Number(row.down ?? 0),
      reasons: Object.fromEntries((['invented', 'generic', 'tone'] as const)
        .map((reason) => [reason, Number(row[reason] ?? 0)])) as Record<FeedbackReason, number>
    }))

    return { outcomes, ratings }
  }
}
