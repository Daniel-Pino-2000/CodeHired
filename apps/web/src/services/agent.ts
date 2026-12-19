import type { Level, StructuredResume, Workplace } from '@codehired/shared/api'
import { AGENT_URL } from '../config.ts'
import { useAiStatusStore } from '../store/aiStatusStore.ts'
import { signOutLocally } from '../store/authStore.ts'
import { ApiError } from './api.ts'

// The agent service (apps/agent/codehired_agent/app.py): POST /agent/fit-check (fitcheck.py), and
// the assistant's POST /agent/chat and POST /agent/actions/:id/confirm. The agent speaks snake_case.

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
  // The prompt the posting was read with (#234); missing from the sample demo's frozen check
  prompt_version?: string
  cached: boolean
  checked_at: string
}

// Messages for errors that come without one from the agent: a proxy that couldn't reach it
const FALLBACK_MESSAGES: Record<number, string> = {
  401: 'Sign in to use the agent.',
  429: 'Too many checks at once. Try again in a minute.'
}
const UNAVAILABLE = "The fit check isn't available right now. Try again later."

// Every agent route needs the session, so a 401 means it ended (#158): the page shows the
// signed-out state, with its sign-in link, instead of a "Sign in" error under a signed-in header.
async function agentError (response: Response) {
  if (response.status === 401) signOutLocally()
  const data: { detail?: unknown, code?: unknown } = await response.json().catch(() => ({}))
  const message = typeof data.detail === 'string' ? data.detail : FALLBACK_MESSAGES[response.status] ?? UNAVAILABLE
  // `ai_paused`: the AI features were paused (#220), so the entry points show the notice from now on
  if (data.code === 'ai_paused') useAiStatusStore.getState().markPaused(message)
  // `email_unverified`: the account must verify its email first (#182)
  const code = data.code === 'email_unverified' || data.code === 'ai_paused' ? data.code : undefined
  return new ApiError(message, response.status, undefined, code)
}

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
  if (!response.ok) throw await agentError(response)
  return await response.json() as FitCheckResult
}

// Tailor my application (#135): POST /agent/tailor/questions, then POST /agent/tailor

export interface GapQuestion {
  // A technology slug, or `req-<hash>` for a requirement that is not a technology
  topic: string
  label: string
  question: string
  // The posting's words, when the fit check quoted them
  quote: string | null
  // False when the posting lists it as a plus
  required: boolean
  // The answer the user saved before, if any
  answer: string | null
}

export interface GapQuestions {
  job_id: string
  verdict: FitVerdict
  verdict_label: string
  score: number | null
  questions: GapQuestion[]
  fit_cached: boolean
}

// A line of the user's resume or one of their answers (`A1`). From the structured resume they
// reviewed (#135): a line (`b12`) or the role, education entry or section it is under (`r1`, `e1`,
// `s1`), their headline (`h1`) or skills (`k1`). Without one, a line of the file (`L3`).
export interface TailorSource {
  id: string
  kind: 'resume' | 'answer'
  text: string
}

export interface TailorParagraph {
  text: string
  sources: string[]
}

// A change to the resume that passed both checks. `replace`: a new wording of the line `replaces`
// names. `add`: a new line after the line `after` names, or last under the role, education entry
// or section it names. `skills`: the skills list (`k1`) as `skills` gives it.
export interface TailorSuggestion {
  id: string
  kind: 'replace' | 'add' | 'skills'
  // The resume lines it changes or comes from, and the headers and answers it uses
  sources: string[]
  // The line it takes the place of (`b12`, or `L3` without a structured resume), `k1` for the
  // skills list; empty for a new line
  replaces: string
  // For a new line: a line (`b12`, `L3`) or a header (`r1`, `e1`, `s1`); otherwise empty
  after: string
  // The line as it reads; for the skills list, "Skills: " and the list
  text: string
  // For the skills list: the whole list in its new order
  skills: string[]
  why: string
}

export interface TailorRemoved {
  part: 'cover_letter' | 'suggestion'
  text: string
  reason: string
  by: 'code' | 'verifier'
}

// The resume part of a result: the checked changes, what the checks removed and the sources cited.
// Tailoring for a job and strengthening for target roles both answer with it.
export interface ResumeChanges {
  suggestions: TailorSuggestion[]
  removed: TailorRemoved[]
  sources: TailorSource[]
  // The `reviewedAt` of the structured resume it was written from; null when written from the
  // file's lines
  resume_reviewed_at: string | null
}

export interface Tailoring extends ResumeChanges {
  job_id: string
  greeting: string
  cover_letter: TailorParagraph[]
  closing: string
  answers_used: number
  model: string
  prompt_version: string
  generated_at: string
}

async function postAgent<T> (path: string, body: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${AGENT_URL ?? ''}${path}`, {
    method: 'POST',
    signal,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw await agentError(response)
  return await response.json() as T
}

export const getGapQuestions = (jobId: string, { signal }: { signal?: AbortSignal } = {}) =>
  postAgent<GapQuestions>('/agent/tailor/questions', { job_id: jobId }, signal)

export const tailorApplication = (jobId: string, { signal }: { signal?: AbortSignal } = {}) =>
  postAgent<Tailoring>('/agent/tailor', { job_id: jobId }, signal)

// Strengthen my resume for my target roles (#135): POST /agent/strengthen/questions, then POST
// /agent/strengthen. The target roles are the jobs CodeHired recommends for the profile (#133).

export interface TargetJob {
  id: string
  title: string
  company: string
  level: Level
}

// A technology the target jobs list
export interface TargetDemand {
  // The technology's slug: the topic its gap question's answer is saved under
  topic: string
  label: string
  // How many of the target jobs list it
  jobs: number
  // Where the resume names it ("Backend Engineer at Initech, 2020 - 2024", "Skills list",
  // "Line 4"); empty when it doesn't
  found_in: string[]
  // The user said where they used it, in a saved answer
  answered: boolean
}

export interface TargetRoles {
  jobs: TargetJob[]
  // Most asked first
  demand: TargetDemand[]
}

export interface StrengthenQuestions {
  targets: TargetRoles
  questions: GapQuestion[]
}

export interface Strengthening extends ResumeChanges {
  targets: TargetRoles
  answers_used: number
  model: string
  prompt_version: string
  generated_at: string
}

export const getStrengthenQuestions = ({ signal }: { signal?: AbortSignal } = {}) =>
  postAgent<StrengthenQuestions>('/agent/strengthen/questions', {}, signal)

export const strengthenResume = ({ signal }: { signal?: AbortSignal } = {}) =>
  postAgent<Strengthening>('/agent/strengthen', {}, signal)

// Resume parsing (#135): POST /agent/resume/parse reads the uploaded resume into a structured one
// for the user to review. Every word kept is the resume's own; nothing is stored until they save.

export interface ResumeParse {
  resume: StructuredResume
  // The upload it was read from, which the save sends back
  uploaded_at: string
  // Resume lines placed nowhere
  unplaced: string[]
  // Fields the model gave that aren't copied from the resume, so they were left out
  dropped: Array<{ field: string, text: string }>
  truncated: boolean
  model: string
  prompt_version: string
  parsed_at: string
}

export async function readResume ({ signal }: { signal?: AbortSignal } = {}): Promise<ResumeParse> {
  const response = await fetch(`${AGENT_URL ?? ''}/agent/resume/parse`, {
    method: 'POST',
    signal,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  })
  if (!response.ok) throw await agentError(response)
  return await response.json() as ResumeParse
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

// A tool the agent ran to answer: shown so the user sees what it looked up
export interface ChatToolCall {
  name: string
  arguments: Record<string, unknown> | string
  ok: boolean
}

// A write the agent proposed; nothing is saved until the user confirms it
export interface PendingAction {
  id: string
  summary: string
  expires_at: string
}

export interface ChatReply {
  answer: string
  stop_reason: 'answer' | 'step_limit' | 'token_budget' | 'provider_error'
  pending_actions: PendingAction[]
  tool_calls: ChatToolCall[]
  trajectory_id: string
  steps: number
  // Messages left today, or null where there is no cap
  chats_left_today: number | null
}

export interface ConfirmedAction {
  status: 'done'
  summary: string
  application: { id: number, title: string, company: string }
}

// The server keeps no chat state: each message carries the conversation so far (at most 20 turns)
export const MAX_HISTORY = 20

export async function sendChat (message: string, history: ChatTurn[], { signal }: { signal?: AbortSignal } = {}): Promise<ChatReply> {
  const response = await fetch(`${AGENT_URL ?? ''}/agent/chat`, {
    method: 'POST',
    signal,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, history: history.slice(-MAX_HISTORY) })
  })
  if (!response.ok) throw await agentError(response)
  return await response.json() as ChatReply
}

export async function confirmAction (id: string): Promise<ConfirmedAction> {
  const response = await fetch(`${AGENT_URL ?? ''}/agent/actions/${encodeURIComponent(id)}/confirm`, {
    method: 'POST',
    credentials: 'include'
  })
  if (!response.ok) throw await agentError(response)
  return await response.json() as ConfirmedAction
}
