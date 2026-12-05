import * as Sentry from '@sentry/node'
import { CONFIG } from './config.js'

// Error tracking, a no-op without SENTRY_DSN. Only errors that answer 500 are reported (see the
// error handler); a client's mistake (400, 404...) never is. The error and its stack only: no
// request bodies (a password), cookies (the session), headers or query strings.
if (CONFIG.SENTRY_DSN) {
  Sentry.init({
    dsn: CONFIG.SENTRY_DSN,
    environment: CONFIG.DEPLOY_ENV,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false
    },
    // Errors only: performance tracing would spend the free plan's quota
    tracesSampleRate: 0
  })
}

// Sends the error and waits (2 s at most) until it has left: a serverless function can be frozen
// as soon as it has answered, which would drop an event still in the queue
export async function reportError (error: unknown) {
  if (!CONFIG.SENTRY_DSN) return
  Sentry.captureException(error)
  await Sentry.flush(2000)
}
