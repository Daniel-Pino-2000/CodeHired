const DATABASE_URL = process.env.DATABASE_URL ?? 'file:codehired.db'
// Vercel sets VERCEL=1 in its builds and functions: a deployment is never development, even if
// NODE_ENV were missing (which would otherwise mean insecure cookies and the fallback secret)
const NODE_ENV = process.env.NODE_ENV || (process.env.VERCEL ? 'production' : 'development')
const IS_DEVELOPMENT = NODE_ENV === 'development'

// Signs the session cookies. Development and tests fall back to a fixed secret so the API runs
// without setup; anywhere else it must be set, or the auth routes answer 500.
const JWT_SECRET = process.env.JWT_SECRET || (IS_DEVELOPMENT ? 'codehired-development-secret-not-for-production' : undefined)

export const CONFIG = {
  NODE_ENV,
  // Unset means development; Vercel sets NODE_ENV=production
  IS_DEVELOPMENT,
  PORT: Number(process.env.PORT ?? 3000),
  // `file:codehired.db` locally, `:memory:` in tests, `libsql://<db>.turso.io` in production
  DATABASE_URL,
  DATABASE_AUTH_TOKEN: process.env.DATABASE_AUTH_TOKEN || undefined,
  // Only local databases can be seeded with the fictional demo jobs; a hosted one never is, and
  // the API never lists seed jobs from one
  IS_LOCAL_DATABASE: DATABASE_URL === ':memory:' || DATABASE_URL.startsWith('file:'),
  CORS_ORIGINS: (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  // Proxy hops in front of the API whose X-Forwarded-For is trusted, so rate limits count the
  // client's IP: one on Vercel, none locally (the Vite proxy does not send the header)
  TRUST_PROXY: Number(process.env.TRUST_PROXY || (IS_DEVELOPMENT ? 0 : 1)),
  JWT_SECRET,
  // Error tracking: errors that answer 500 go to Sentry when set, nowhere else when not
  SENTRY_DSN: process.env.SENTRY_DSN || undefined,
  // `production` or `preview` on Vercel, so Sentry tells the two apart
  DEPLOY_ENV: process.env.VERCEL_ENV || NODE_ENV,
  SESSION_COOKIE: 'codehired_session',
  SESSION_DAYS: 7,
  // Login attempts per IP and window; registrations get the same budget. Only development reads
  // AUTH_RATE_LIMIT_MAX (the e2e API raises it, #204): anywhere else the limit is 10.
  AUTH_RATE_LIMIT: { limit: (IS_DEVELOPMENT && Number(process.env.AUTH_RATE_LIMIT_MAX)) || 10, windowMs: 15 * 60 * 1000 },
  // AI job summaries (#19) use the agent's model settings (docs/agent.md): any OpenAI-compatible
  // endpoint. With neither a key nor a base URL, GET /ai/summary/:jobId answers 503.
  AI: {
    BASE_URL: process.env.AGENT_BASE_URL || undefined,
    MODEL: process.env.AGENT_MODEL || undefined,
    API_KEY: process.env.AGENT_API_KEY || undefined
  },
  // Model calls per UTC day for summaries. Gemini's free tier allowed 20 requests a day per model
  // when measured (#94), shared with the agent, so summaries stop at 15 by default.
  AI_SUMMARY_DAILY_LIMIT: Number(process.env.AI_SUMMARY_DAILY_LIMIT || 15),
  // Summary requests per IP and window, cached ones included
  AI_SUMMARY_RATE_LIMIT: { limit: 5, windowMs: 60 * 1000 },
  // The admin pages (#232): user ids, comma-separated, never email addresses. There is no admin
  // role; anyone else gets 404 there. Unset means no admins.
  ADMIN_USER_IDS: parseUserIds(process.env.ADMIN_USER_IDS),
  // The admin page's reference lines (#261). The agent's model provider's requests in any 24
  // hours (Groq's free plan for gpt-oss-120b: 100, over a rolling window), drawn on the calls
  // chart; and the site's own token budget per UTC day, which the agent enforces and reads from the
  // same variable (every function of the Vercel project sees the same ones), on the tokens chart.
  AI_MODEL_REQUESTS_PER_DAY: Number(process.env.AI_MODEL_REQUESTS_PER_DAY || 100),
  AGENT_DAILY_TOKEN_BUDGET: Number(process.env.AGENT_DAILY_TOKEN_BUDGET || 160_000),
  // Job alert emails (#22), sent by `pnpm alerts` through Gmail or Resend. Without a sender and
  // the site's address, the digest is skipped. The API reads the same settings to email
  // verification links (#182).
  ALERTS: {
    // The Gmail API, from a Gmail account made for CodeHired (#144): its OAuth client and the
    // refresh token from authorizing it with the `gmail.send` scope. Used when all three are set
    GMAIL_CLIENT_ID: process.env.GMAIL_CLIENT_ID || undefined,
    GMAIL_CLIENT_SECRET: process.env.GMAIL_CLIENT_SECRET || undefined,
    GMAIL_REFRESH_TOKEN: process.env.GMAIL_REFRESH_TOKEN || undefined,
    // Resend, when the Gmail settings aren't set
    RESEND_API_KEY: process.env.RESEND_API_KEY || undefined,
    // `CodeHired <name@gmail.com>` (the Gmail account itself), or for Resend
    // `CodeHired <alerts@your-domain>` on a domain verified there
    FROM: process.env.ALERTS_FROM || undefined,
    // The web app's public address, for the links in the emails
    SITE_URL: process.env.SITE_URL?.replace(/\/+$/, '') || undefined,
    // Under Resend's free tier (100 emails a day, 3,000 a month) and far under Gmail's (about 500 a day)
    DAILY_LIMIT: Number(process.env.ALERTS_DAILY_LIMIT || 90),
    MONTHLY_LIMIT: Number(process.env.ALERTS_MONTHLY_LIMIT || 2900)
  },
  // Development and the end-to-end tests: emails the API sends (the verification links, #182) are
  // written to this folder instead (`.mail-outbox` in apps/api/.env.example). Ignored in production.
  MAIL_OUTBOX_DIR: NODE_ENV === 'production' ? undefined : process.env.MAIL_OUTBOX_DIR || undefined,
  // POST /auth/resend-verification per signed-in user: once a minute and 5 times a day (#182)
  RESEND_VERIFICATION_LIMITS: [
    { limit: 1, windowMs: 60 * 1000 },
    { limit: 5, windowMs: 24 * 60 * 60 * 1000 }
  ],
  // Uploaded resume files (#114), kept in a private Vercel Blob store. Connecting the store to
  // the project sets BLOB_STORE_ID (the SDK then signs in with the deployment's OIDC token);
  // BLOB_READ_WRITE_TOKEN works outside Vercel. With neither, uploads are off.
  RESUME: {
    STORAGE_CONFIGURED: Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN),
    MAX_BYTES: 5 * 1024 * 1024,
    // Upload URLs, confirmations and removals per IP and window: each one costs Blob operations
    RATE_LIMIT: { limit: 20, windowMs: 15 * 60 * 1000 }
  },
  DEFAULT_PAGE_SIZE: 10,
  MAX_PAGE_SIZE: 50,
  DEFAULT_COMPANIES_PAGE_SIZE: 24,
  MAX_COMPANIES_PAGE_SIZE: 100
} as const

// Settings a production API cannot run without. The server and the Vercel function call this
// before answering anything, so a missing secret fails the deployment's every request (and its
// logs say why) instead of only the sign-in routes. Development and tests skip it.
export function assertProductionConfig ({ NODE_ENV, JWT_SECRET }: { NODE_ENV: string, JWT_SECRET: string | undefined } = CONFIG) {
  if (NODE_ENV !== 'production') return
  if (!JWT_SECRET) {
    throw new Error('JWT_SECRET is not set: it is required in production (see docs/deploy.md)')
  }
  if (JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET is too short: use at least 32 random characters (see docs/deploy.md)')
  }
}

// `1, 42` -> {1, 42}; anything that isn't a whole number is left out
export function parseUserIds (value: string | undefined): ReadonlySet<number> {
  const ids = (value ?? '').split(/[\s,;]+/).filter((entry) => /^\d+$/.test(entry)).map(Number)
  return new Set(ids)
}
