import { AGENT_URL } from '../config.ts'
import { editDistance } from '../utils/editDistance.ts'
import { inResume, suggestionText, type ResumeDraft } from '../utils/resumeDraft.ts'

// How users treat the agent's suggestions (#234), sent to the agent's POST /agent/feedback/*
// (apps/agent/codehired_agent/feedback.py) as names and numbers only: what happened to each
// suggestion and paragraph (kept, edited by how many characters, or rejected), a letter written
// again, and a thumb up or down with one optional reason. No resume or letter text and no user id
// leaves the browser: the edit distance is computed here.
//
// Sending never blocks or fails what the user is doing: nothing waits for the answer, and every
// error is ignored.

export type FeedbackFeature = 'tailor' | 'strengthen' | 'fit-check'

// One result the user was shown
export interface FeedbackTarget {
  feature: FeedbackFeature
  // Random, made here for this result: a later download replaces its earlier outcomes
  resultKey: string
  promptVersion: string
  model: string
}

export type PartOutcome =
  | { part: 'replace' | 'add' | 'skills' | 'paragraph', outcome: 'kept' | 'rejected', edit_distance: null }
  | { part: 'replace' | 'add' | 'skills' | 'paragraph', outcome: 'edited', edit_distance: number }

export type Rating = 'up' | 'down'
export type RatingReason = 'invented' | 'generic' | 'tone'

const KEY_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

// 16 random letters and digits
export function newResultKey (): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => KEY_CHARS[byte % KEY_CHARS.length]).join('')
}

export function feedbackTarget (feature: FeedbackFeature, result: { model: string, prompt_version?: string }): FeedbackTarget {
  return { feature, resultKey: newResultKey(), promptVersion: result.prompt_version ?? '-', model: result.model }
}

function send (path: string, target: FeedbackTarget, body: object) {
  if (AGENT_URL === null) return
  try {
    fetch(`${AGENT_URL}/agent/feedback/${path}`, {
      method: 'POST',
      credentials: 'include',
      // Sent even when the page is closing
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        feature: target.feature,
        result_key: target.resultKey,
        prompt_version: target.promptVersion,
        model: target.model,
        ...body
      })
    }).catch(() => {})
  } catch {
    // Feedback is best effort
  }
}

function outcome (part: PartOutcome['part'], before: string, after: string | null): PartOutcome {
  if (after === null || !after.trim()) return { part, outcome: 'rejected', edit_distance: null }
  if (after.trim() === before.trim()) return { part, outcome: 'kept', edit_distance: null }
  return { part, outcome: 'edited', edit_distance: editDistance(before.trim(), after.trim()) }
}

// Each suggestion of the resume as the user downloads it: in place as written, edited, or not used
// (turned down, removed or emptied). A suggestion whose place was gone isn't in the draft.
export function resumeOutcomes (draft: ResumeDraft): PartOutcome[] {
  const lines = draft.sections.flatMap((s) => s.entries.flatMap((e) => e.lines))
  return lines.flatMap((line) => {
    if (!line.suggestion) return []
    const used = line.useSuggestion && inResume(line)
    return [outcome(line.suggestion.kind, suggestionText(line.suggestion), used ? line.text : null)]
  })
}

// Each paragraph of the letter as the user copies or downloads it
export function letterOutcomes (paragraphs: { text: string, original: string }[]): PartOutcome[] {
  return paragraphs.map((p) => outcome('paragraph', p.original, p.text))
}

export function recordOutcomes (target: FeedbackTarget, scope: 'resume' | 'letter', outcomes: PartOutcome[]) {
  if (outcomes.length === 0) return
  send('outcomes', target, { scope, outcomes })
}

export function recordRegenerated (target: FeedbackTarget) {
  send('regenerated', target, {})
}

export function recordRating (target: FeedbackTarget, rating: Rating | null, reason: RatingReason | null) {
  send('rating', target, { rating, reason: rating === 'down' ? reason : null })
}
