import { db } from '../db/database.js'
import { FeedbackModel } from './feedback.js'
import type { ModelCallFeatureDay, ModelCallOutcome, ModelCallStats } from '../types.js'

// The agent's model call rows (migration 026, written by apps/agent/codehired_agent/monitoring.py):
// anonymous, no text. This only reads them, for the admin page (#232), with the feedback rows
// (models/feedback.ts, #234).

type Stats = Omit<ModelCallStats, 'modelRequestsPerDay' | 'siteTokensPerDay'>

const DAY = "strftime('%Y-%m-%d', at, 'unixepoch')"
// The rows the provider counted as a request: not a paused request (no call made) and not a 429
// (refused, which costs nothing)
const REQUEST = "outcome NOT IN ('paused', 'rate-limited', 'daily-limit')"

// The nearest-rank percentile of sorted values
export function percentile (sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]
}

export class ModelCallModel {
  // The last `days` UTC days, today included
  static async stats (days: number, now = Date.now()): Promise<Stats> {
    const start = new Date(now)
    start.setUTCHours(0, 0, 0, 0)
    start.setUTCDate(start.getUTCDate() - (days - 1))
    const since = start.getTime() / 1000

    const perDayRows = await db.execute({
      sql: `SELECT ${DAY} AS day, feature, outcome, COUNT(*) AS calls,
              SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens
            FROM agent_model_calls WHERE at >= ? GROUP BY day, feature, outcome ORDER BY day, feature`,
      args: [since]
    })
    const perDay = new Map<string, ModelCallFeatureDay>()
    for (const row of perDayRows.rows) {
      const key = `${String(row.day)} ${String(row.feature)}`
      let entry = perDay.get(key)
      if (!entry) {
        entry = {
          day: String(row.day),
          feature: String(row.feature),
          calls: 0,
          outcomes: { ok: 0, 'rate-limited': 0, 'daily-limit': 0, error: 0, paused: 0 },
          inputTokens: 0,
          outputTokens: 0
        }
        perDay.set(key, entry)
      }
      const calls = Number(row.calls)
      entry.calls += calls
      const outcome = String(row.outcome) as ModelCallOutcome
      if (outcome in entry.outcomes) entry.outcomes[outcome] += calls
      entry.inputTokens += Number(row.input_tokens ?? 0)
      entry.outputTokens += Number(row.output_tokens ?? 0)
    }

    const latencyRows = await db.execute({
      sql: 'SELECT feature, step, outcome, latency_ms FROM agent_model_calls WHERE at >= ? ORDER BY feature, latency_ms',
      args: [since]
    })
    const byFeature = new Map<string, { calls: number, errors: number, rateLimited: number, latencies: number[] }>()
    for (const row of latencyRows.rows) {
      const feature = String(row.feature)
      const entry = byFeature.get(feature) ?? { calls: 0, errors: 0, rateLimited: 0, latencies: [] }
      byFeature.set(feature, entry)
      entry.calls += 1
      const outcome = String(row.outcome)
      if (outcome === 'error') entry.errors += 1
      if (outcome === 'rate-limited' || outcome === 'daily-limit') entry.rateLimited += 1
      // A streamed chat call the user stopped (#235) ends early: its time says nothing of the model's
      if (outcome === 'ok' && row.step !== 'stopped') entry.latencies.push(Number(row.latency_ms))
    }
    const features = [...byFeature.entries()].map(([feature, entry]) => ({
      feature,
      calls: entry.calls,
      errorShare: entry.errors / entry.calls,
      rateLimitShare: entry.rateLimited / entry.calls,
      p50Ms: percentile(entry.latencies, 50),
      p95Ms: percentile(entry.latencies, 95)
    }))

    const tokenRows = await db.execute({
      sql: `SELECT ${DAY} AS day, SUM(input_tokens + output_tokens) AS tokens, COUNT(*) AS calls
            FROM agent_model_calls WHERE at >= ? AND ${REQUEST} GROUP BY day ORDER BY day`,
      args: [since]
    })
    // Groq's free plan counts requests over a rolling 24 hours, not per UTC day (#261)
    const last24Rows = await db.execute({
      sql: `SELECT COUNT(*) AS calls, SUM(input_tokens + output_tokens) AS tokens
            FROM agent_model_calls WHERE at > ? AND ${REQUEST}`,
      args: [now / 1000 - 24 * 60 * 60]
    })
    const tokensPerDay = tokenRows.rows.map((row) => ({
      day: String(row.day),
      tokens: Number(row.tokens ?? 0),
      calls: Number(row.calls)
    }))

    const removalRows = await db.execute({
      sql: `SELECT ${DAY} AS day, feature, prompt_version, COUNT(*) AS documents,
              SUM(claims_removed) AS claims_removed, SUM(verifier_removed) AS verifier_removed
            FROM agent_model_calls WHERE at >= ? AND verifier_removed IS NOT NULL
            GROUP BY day, feature, prompt_version ORDER BY day, feature, prompt_version`,
      args: [since]
    })
    const removals = removalRows.rows.map((row) => ({
      day: String(row.day),
      feature: String(row.feature),
      promptVersion: String(row.prompt_version),
      documents: Number(row.documents),
      claimsRemoved: Number(row.claims_removed ?? 0),
      verifierRemoved: Number(row.verifier_removed ?? 0)
    }))

    return {
      since: start.toISOString().slice(0, 10),
      days,
      totalCalls: latencyRows.rows.length,
      perDay: [...perDay.values()],
      features,
      tokensPerDay,
      last24Hours: {
        calls: Number(last24Rows.rows[0]?.calls ?? 0),
        tokens: Number(last24Rows.rows[0]?.tokens ?? 0)
      },
      removals,
      // How users treat the suggestions, over the same days (#234)
      feedback: await FeedbackModel.stats(since)
    }
  }
}
