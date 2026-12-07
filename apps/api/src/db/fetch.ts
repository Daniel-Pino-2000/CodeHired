// The `fetch` the libSQL client uses to reach a hosted (Turso) database. When Turso refuses a
// request, the client throws only "Server returned HTTP status 400" and discards the response
// body, which holds the reason. This logs the status, the path and the body first. It never logs
// the host or headers: the auth token is in a header.
type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

const MAX_BODY_LENGTH = 500

export function withErrorDetail (fetchImpl: Fetch = (input, init) => globalThis.fetch(input, init), log = console.error) {
  return async (input: Request | string | URL, init?: RequestInit) => {
    const res = await fetchImpl(input, init)
    if (!res.ok) {
      const url = new URL(input instanceof Request ? input.url : input)
      const body = await res.clone().text().catch(() => '')
      log(`Database request ${url.pathname} failed with HTTP ${res.status}: ${body.slice(0, MAX_BODY_LENGTH) || '(empty body)'}`)
    }
    return res
  }
}
