import type { ApiErrorBody } from '@codehired/shared/api'
import { API_URL } from '../config.ts'

export class ApiError extends Error {
  status: number
  // Field errors from a 400 (`{ email: ['Invalid email address'] }`), when the API sends them
  details: Record<string, string[]>

  constructor (message: string, status: number, details?: Record<string, string[]>) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.details = details ?? {}
  }
}

// The HTTP status of an API error (404, 409...), or undefined for anything else: the network
// failed, or the request was aborted
export const errorStatus = (error: unknown): number | undefined => (error instanceof ApiError ? error.status : undefined)

// What a `catch` caught, as an Error to keep in state and show its message
export const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

// Told when a request that needs a session gets a 401: the session ended (it expired, the account
// signed out in another tab, or the token predates #152's session check). The page loaded signed in
// and only checks GET /auth/me on load, so without this it keeps showing a user the server no
// longer knows (#158). authStore registers signOutLocally; a listener set from outside keeps this
// file from importing the store, which imports it.
let sessionEndedListener = () => {}
export const onSessionEnded = (listener: () => void) => { sessionEndedListener = listener }
export const reportSessionEnded = () => sessionEndedListener()

// The auth routes answer 401 for a wrong email or password, which ends no session
function checkSession (path: string, status: number) {
  if (status === 401 && !path.startsWith('/auth/')) reportSessionEnded()
}

interface RequestOptions {
  body?: unknown
  signal?: AbortSignal
}

// Sends the session cookie with every request. The web app calls the API on its own origin, so
// `same-origin` would do; `include` also covers a VITE_API_URL on another origin.
// `T` is what the route answers with, from the API's shared types (`@codehired/shared/api`). The
// answer isn't checked at runtime: the shared types are what keep both sides in step.
async function request<T> (method: string, path: string, { body, signal }: RequestOptions = {}): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    signal,
    credentials: 'include',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })

  if (!response.ok) {
    checkSession(path, response.status)
    throw await apiError(response)
  }

  // A 204 has no body: those routes are called with `T` = `null`
  return (response.status === 204 ? null : await response.json()) as T
}

// The API answers errors with `{ error, details? }`
async function apiError (response: Response) {
  const data: Partial<ApiErrorBody> = await response.json().catch(() => ({}))
  return new ApiError(data.error ?? response.statusText, response.status, data.details)
}

// GETs a plain-text answer and hands it to `onText` piece by piece, as it arrives. Resolves once
// the whole text is in; an API error throws an ApiError, and a connection cut halfway a TypeError.
export async function streamText (path: string, onText: (text: string) => void, { signal }: Signal = {}) {
  const response = await fetch(`${API_URL}${path}`, { signal, credentials: 'include' })
  if (!response.ok) {
    checkSession(path, response.status)
    throw await apiError(response)
  }

  if (!response.body) return onText(await response.text())

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  for (;;) {
    const { done, value } = await reader.read()
    // `stream: true` keeps a character split between two pieces for the next one
    const text = decoder.decode(value, { stream: !done })
    if (text) onText(text)
    if (done) return
  }
}

interface Signal {
  signal?: AbortSignal
}

export const getJson = <T>(path: string, { signal }: Signal = {}) => request<T>('GET', path, { signal })
export const postJson = <T>(path: string, body?: unknown, { signal }: Signal = {}) => request<T>('POST', path, { body, signal })
export const putJson = <T>(path: string, body?: unknown, { signal }: Signal = {}) => request<T>('PUT', path, { body, signal })
export const patchJson = <T>(path: string, body?: unknown, { signal }: Signal = {}) => request<T>('PATCH', path, { body, signal })
export const deleteJson = <T = null>(path: string, body?: unknown, { signal }: Signal = {}) => request<T>('DELETE', path, { body, signal })

// Every query parameter GET /jobs understands
const JOBS_PARAMS = [
  'text', 'technology', 'level', 'workplace', 'employmentType', 'postedWithin', 'state',
  'minSalary', 'hasSalary', 'source', 'company', 'sort', 'limit', 'offset'
] as const

// GET /jobs filters as the web app holds them: strings from the URL, plus the page's numbers.
// The API validates each one.
export type JobsQuery = Partial<Record<(typeof JOBS_PARAMS)[number], string | number | null>>

// `text=...&level=...`, skipping empty filters
function jobsQueryString (filters: JobsQuery) {
  const params = new URLSearchParams()

  for (const key of JOBS_PARAMS) {
    const value = filters[key]
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }

  return params.toString()
}

// Builds `/jobs?text=...&level=...`
export const jobsPath = (filters: JobsQuery) => `/jobs?${jobsQueryString(filters)}`

// "Recommended for you": the same filters, always ranked by fit (`sort` is not sent)
export const recommendationsPath = (filters: JobsQuery) =>
  `/me/recommendations?${jobsQueryString({ ...filters, sort: null })}`

export const jobPath = (id: string) => `/jobs/${encodeURIComponent(id)}`
export const aiSummaryPath = (jobId: string) => `/ai/summary/${encodeURIComponent(jobId)}`

export const companiesPath = ({ limit, offset = 0 }: { limit: number, offset?: number }) =>
  `/companies?${new URLSearchParams({ limit: String(limit), offset: String(offset) })}`
export const companyPath = (slug: string) => `/companies/${encodeURIComponent(slug)}`

export const SOURCES_PATH = '/sources'

// Job alerts (#22)
export const SAVED_SEARCHES_PATH = '/me/saved-searches'
export const savedSearchPath = (id: number) => `${SAVED_SEARCHES_PATH}/${id}`
export const unsubscribePath = (token: string) => `/alerts/unsubscribe?${new URLSearchParams({ token })}`
