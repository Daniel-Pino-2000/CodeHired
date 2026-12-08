import type { Level, Workplace } from '@codehired/shared/api'
import { AGENT_URL } from '../config.ts'
import { ApiError } from './api.ts'

// POST /agent/fit-check on the agent service (apps/agent/codehired_agent/fitcheck.py). The agent
// speaks snake_case, like its other routes.

export type FitVerdict = 'strong' | 'possible' | 'stretch' | 'not_a_fit'

export type FitCategory =
  | 'work_authorization'
  | 'clearance'
  | 'location'
  | 'office_days'
  | 'experience'
  | 'required_skill'
  | 'nice_to_have_skill'
  | 'salary'
  | 'other'

export type FitTopic = 'salary' | 'work_authorization' | 'location' | 'office_days' | 'experience'

type Match = 'match' | 'close' | 'mismatch' | 'unknown'

export interface FitFinding {
  category: FitCategory
  requirement: string
  // Word for word from the description: the agent drops a finding whose quote isn't there
  quote: string
  required: boolean
  // How the candidate compares; 'unknown' when the profile can't tell (citizenship, clearance...)
  candidate: 'meets' | 'gap' | 'unknown'
  deal_breaker: boolean
}

export interface FitCheckResult {
  job_id: string
  verdict: FitVerdict
  verdict_label: string
  // The fixed-rule fit score, 0-100, or null when there is nothing to compare
  score: number | null
  reasons: string[]
  findings: FitFinding[]
  matched_skills: string[]
  missing_skills: string[]
  job_level: Level
  // Every level and workplace the profile names; empty for any (or no profile)
  wanted_levels: Level[]
  level_match: Match
  job_workplace: Workplace
  wanted_workplaces: Workplace[]
  workplace_match: Match
  not_stated: FitTopic[]
  skills_source: 'profile' | 'resume'
  model: string
  cached: boolean
  checked_at: string
}

// Messages for errors that come without one from the agent: a proxy that couldn't reach it
const FALLBACK_MESSAGES: Record<number, string> = {
  401: 'Sign in to check how well this job fits you.',
  429: 'Too many checks at once. Try again in a minute.'
}
const UNAVAILABLE = "The fit check isn't available right now. Try again later."

// Runs the check with the session cookie. Errors are ApiErrors with a message written for people:
// FastAPI sends it as `detail` (a list for a malformed request, which the UI never sends).
export async function checkFit (jobId: string, { signal }: { signal?: AbortSignal } = {}): Promise<FitCheckResult> {
  const response = await fetch(`${AGENT_URL ?? ''}/agent/fit-check`, {
    method: 'POST',
    signal,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ job_id: jobId })
  })
  if (!response.ok) {
    const data: { detail?: unknown } = await response.json().catch(() => ({}))
    const message = typeof data.detail === 'string' ? data.detail : FALLBACK_MESSAGES[response.status] ?? UNAVAILABLE
    throw new ApiError(message, response.status)
  }
  return await response.json() as FitCheckResult
}
