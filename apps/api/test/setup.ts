// Preloaded with `--import` before any test file, so it runs before `config.ts` reads the env.
// Every test file runs in its own process and gets its own empty in-memory database.
process.env.DATABASE_URL = ':memory:'
process.env.CORS_ORIGINS = 'http://localhost:5173'

// Tests must never hit the network: code that fetches gets a fake `fetch` injected instead
globalThis.fetch = () => Promise.reject(new Error('Tests must not use the network: inject a fake fetch'))

// Emails are never written to a development outbox or sent: tests that send pass a fake mailer
// (createApp's `verification`), and the others run with none
process.env.MAIL_OUTBOX_DIR = ''
for (const name of ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'RESEND_API_KEY']) delete process.env[name]
