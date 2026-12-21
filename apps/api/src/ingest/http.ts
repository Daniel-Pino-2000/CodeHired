// HTTP client for source adapters. Being a good citizen: every request has a timeout, failures
// that may be temporary are retried with exponential backoff, only a few requests run at once,
// and the User-Agent says who is asking and where to find us.
export const USER_AGENT = 'CodeHired/0.1 (+https://github.com/Daniel-Pino-2000/CodeHired)'

// Rate limited, or a server error that a later attempt may not hit
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])

export class HttpError extends Error {
  constructor (readonly status: number, readonly url: string, readonly method = 'GET') {
    super(`${method} ${url} responded ${status}`)
    this.name = 'HttpError'
  }
}

// A failure that a later run may not hit: rate limited, a server error or a network failure. A 404
// or a 403 will answer the same tomorrow.
export function isTransientError (error: unknown) {
  if (error instanceof HttpError) return RETRYABLE_STATUSES.has(error.status)
  // Network error or timeout, wrapped by the client after its last attempt
  return error instanceof Error && error.cause !== undefined
}

export interface HttpClientOptions {
  // Per attempt, including reading the body
  timeoutMs?: number
  // Attempts after the first one
  retries?: number
  // Delay before the first retry; it doubles on every retry, up to `maxDelayMs`
  baseDelayMs?: number
  maxDelayMs?: number
  // Requests in flight at the same time, across everything that shares this client
  concurrency?: number
  // Least time between the starts of two requests, for APIs that rate limit hard (Workable)
  minIntervalMs?: number
  // Injected by tests, which must never hit the network
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

// Why a request got no response, for the log: "timed out after 15000ms", "fetch failed (ECONNRESET)"
export function describeFailure (error: unknown, timeoutMs: number) {
  if (!(error instanceof Error)) return String(error)
  if (error.name === 'TimeoutError') return `timed out after ${timeoutMs}ms`
  if (error.name === 'AbortError') return 'aborted'
  // Node's fetch says only "fetch failed" and keeps the socket error, with its code, as the cause
  const cause = error.cause as { code?: unknown, message?: unknown } | undefined
  const detail = typeof cause?.code === 'string' ? cause.code : typeof cause?.message === 'string' ? cause.message : ''
  return detail && !error.message.includes(detail) ? `${error.message} (${detail})` : error.message
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Runs at most `concurrency` tasks at once; the rest wait in order
export function createLimiter (concurrency: number) {
  let active = 0
  const queue: Array<() => void> = []

  return async function limit<T> (task: () => Promise<T>): Promise<T> {
    if (active < concurrency) {
      active++
    } else {
      // The task that finishes hands its slot over, so `active` stays the same
      await new Promise<void>((resolve) => queue.push(resolve))
    }

    try {
      return await task()
    } finally {
      const next = queue.shift()
      if (next) next()
      else active--
    }
  }
}

// `Retry-After` is either a number of seconds or an HTTP date
function retryAfterMs (response: Response) {
  const header = response.headers.get('retry-after')
  if (!header) return null
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return Number.isFinite(ms) ? Math.max(0, ms) : null
}

export function createHttpClient ({
  timeoutMs = 15_000,
  retries = 3,
  baseDelayMs = 500,
  maxDelayMs = 30_000,
  concurrency = 4,
  minIntervalMs = 0,
  fetch: fetchImpl = globalThis.fetch,
  sleep = wait,
  now = Date.now
}: HttpClientOptions = {}) {
  const limiter = createLimiter(concurrency)
  // When the last request was let through, to keep `minIntervalMs` between starts
  let lastStart = -Infinity
  const limit = <T>(task: () => Promise<T>) => limiter(async () => {
    if (minIntervalMs > 0) {
      const delay = lastStart + minIntervalMs - now()
      // Taken before sleeping, so a request waiting in parallel counts from this one
      lastStart = now() + Math.max(0, delay)
      if (delay > 0) await sleep(delay)
    }
    return task()
  })

  // Up to 20% of random jitter, so parallel retries do not all land at the same moment
  const backoff = (retry: number) => {
    const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** retry)
    return delay + Math.random() * delay * 0.2
  }

  interface Send {
    method?: 'GET' | 'POST'
    headers: Record<string, string>
    body?: string
  }

  async function request<T> (url: string, read: (response: Response) => Promise<T>, { method = 'GET', headers, body: payload }: Send) {
    for (let attempt = 0; ; attempt++) {
      let response: Response
      let body: T
      try {
        response = await fetchImpl(url, {
          method,
          headers: { 'User-Agent': USER_AGENT, ...headers },
          body: payload,
          signal: AbortSignal.timeout(timeoutMs)
        })
        if (response.ok) body = await read(response)
      } catch (error) {
        // Network error, timeout or a body cut short
        if (attempt >= retries) {
          const attempts = `${attempt + 1} attempt${attempt === 0 ? '' : 's'}`
          throw new Error(`${method} ${url} failed after ${attempts}: ${describeFailure(error, timeoutMs)}`, { cause: error })
        }
        await sleep(backoff(attempt))
        continue
      }

      if (response.ok) return body!
      // Free the connection; not awaited, the body is not needed
      response.body?.cancel().catch(() => {})
      if (!RETRYABLE_STATUSES.has(response.status) || attempt >= retries) {
        throw new HttpError(response.status, url, method)
      }
      await sleep(Math.min(maxDelayMs, retryAfterMs(response) || backoff(attempt)))
    }
  }

  const readJson = <T>(response: Response) => response.json() as Promise<T>

  return {
    getJson<T = unknown> (url: string, headers: Record<string, string> = {}) {
      return limit(() => request(url, readJson<T>, { headers: { Accept: 'application/json', ...headers } }))
    },
    getText (url: string, headers: Record<string, string> = {}) {
      return limit(() => request(url, (response) => response.text(), { headers }))
    },
    // For the APIs that only take a search as a JSON body (Jooble)
    postJson<T = unknown> (url: string, payload: unknown, headers: Record<string, string> = {}) {
      return limit(() => request(url, readJson<T>, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload)
      }))
    }
  }
}

export type HttpClient = ReturnType<typeof createHttpClient>
