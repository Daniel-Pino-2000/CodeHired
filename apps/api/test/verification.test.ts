import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createClient } from '@libsql/client'
import request from 'supertest'
import type { EmailMessage, Mailer } from '../src/alerts/mailer.js'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { createCallBudget } from '../src/ingest/budget.js'
import { DigestModel } from '../src/models/digest.js'
import { SavedSearchModel } from '../src/models/saved-search.js'
import { DISPOSABLE_EMAIL_MESSAGE } from '../src/schemas/auth.js'
import type { User } from '../src/types.js'
import { isDisposableEmail } from '../src/utils/email-domain.js'
import { sendLaunchEmails } from '../src/verification/launch.js'
import type { VerificationMail } from '../src/verification/send.js'

await runMigrations()

const PASSWORD = 'correct horse battery'
const SITE = 'https://codehired.test'
const NO_LIMIT = { limit: 1000, windowMs: 60_000 }

// A mailer that keeps what it was asked to send
function fakeMailer () {
  const sent: EmailMessage[] = []
  const mailer: Mailer = { send: async (message) => { sent.push(message) } }
  return { sent, mailer }
}

const outbox = fakeMailer()
const verification: VerificationMail = { mailer: outbox.mailer, siteUrl: SITE, budget: null }
const app = createApp({ authRateLimit: NO_LIMIT, verification, resendLimits: [NO_LIMIT] })

// Everything written to the console while this file runs, to prove no token or address is logged
const logged: string[] = []
const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info }
before(() => {
  for (const method of Object.keys(originals) as Array<keyof typeof originals>) {
    console[method] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
  }
})
after(() => {
  Object.assign(console, originals)
  const tokens = outbox.sent.map((message) => tokenFrom(message))
  const addresses = outbox.sent.map((message) => message.to)
  for (const secret of [...tokens, ...addresses]) {
    assert.ok(!logged.some((line) => line.includes(secret)), 'a token or an address was logged')
  }
})

let count = 0
const newEmail = () => `verify${++count}@example.com`

const cookieOf = (res: request.Response) =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((cookie) => cookie.startsWith('codehired_session='))!.split(';')[0]

async function register (testApp = app, email = newEmail()) {
  const res = await request(testApp).post('/auth/register').send({ email, password: PASSWORD, name: 'Ana Smith' })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return { email, cookie: cookieOf(res), user: res.body.user as User }
}

const lastTo = (email: string) => outbox.sent.findLast((message) => message.to === email)
function tokenFrom (message: EmailMessage | undefined) {
  const match = message?.text.match(/\/verify-email\?token=([\w-]+)/)
  assert.ok(match, 'the email holds a verification link')
  return decodeURIComponent(match[1])
}

const verify = (token: string) => request(app).post('/auth/verify-email').send({ token })
const me = async (cookie: string) => (await request(app).get('/auth/me').set('Cookie', cookie)).body.user as User

describe('registering', () => {
  test('starts unverified and signed in, and emails one link to the web app\'s verify page', async () => {
    const { email, user } = await register()
    assert.equal(user.emailVerified, false)
    assert.equal(user.verifyBy, null)
    assert.equal(user.verificationRequired, true)

    const messages = outbox.sent.filter((message) => message.to === email)
    assert.equal(messages.length, 1)
    assert.match(messages[0].subject, /Verify your email/)
    assert.match(messages[0].text, /^Hi Ana Smith,/)
    assert.ok(messages[0].text.includes(`${SITE}/verify-email?token=`))
    assert.ok(messages[0].html.includes(`${SITE}/verify-email?token=`))
  })

  test('stores only the token\'s SHA-256 hash', async () => {
    const { email, user } = await register()
    const token = tokenFrom(lastTo(email))
    const { rows } = await db.execute({ sql: 'SELECT token_hash FROM email_verification_tokens WHERE user_id = ?', args: [user.id] })
    assert.equal(rows.length, 1)
    assert.match(String(rows[0].token_hash), /^[0-9a-f]{64}$/)
    const all = await db.execute('SELECT * FROM email_verification_tokens')
    assert.ok(!JSON.stringify(all.rows).includes(token))
    // 32 random bytes in base64url
    assert.equal(Buffer.from(token, 'base64url').length, 32)
  })

  test('without a way to send email, the account gets 14 days instead of being held back', async () => {
    const noMail = createApp({ authRateLimit: NO_LIMIT, verification: null })
    const { user } = await register(noMail)
    assert.equal(user.emailVerified, false)
    assert.equal(user.verificationRequired, false)
    const days = (Date.parse(user.verifyBy!) - Date.now()) / 86_400_000
    assert.ok(days > 13.9 && days <= 14, `${days} days`)
  })

  test('a provider error still creates the account, and is logged without the address', async () => {
    const failing = createApp({
      authRateLimit: NO_LIMIT,
      verification: { mailer: { send: async () => { throw new Error('Gmail answered 500') } }, siteUrl: SITE, budget: null }
    })
    const email = newEmail()
    const { user } = await register(failing, email)
    assert.equal(user.verificationRequired, true)
    assert.ok(logged.some((line) => line.includes(`user ${user.id} failed: Gmail answered 500`)))
    assert.ok(!logged.some((line) => line.includes(email)))
  })
})

describe('the disposable-domain blocklist', () => {
  test('rejects throwaway domains and their subdomains, whatever the case', async () => {
    for (const email of ['ana@mailinator.com', 'ana@sub.mailinator.com', ' Ana@MAILINATOR.com ']) {
      const res = await request(app).post('/auth/register').send({ email, password: PASSWORD, name: 'Ana' })
      assert.equal(res.status, 400, email)
      assert.deepEqual(res.body.details.email, [DISPOSABLE_EMAIL_MESSAGE])
    }
  })

  test('accepts permanent addresses', async () => {
    assert.equal(isDisposableEmail('ana@gmail.com'), false)
    assert.equal(isDisposableEmail('ana@mail.example.com'), false)
    assert.equal(isDisposableEmail('ana@10minutemail.com'), true)
    const res = await request(app).post('/auth/register').send({ email: `ana${Date.now()}@gmail.com`, password: PASSWORD, name: 'Ana' })
    assert.equal(res.status, 201)
  })
})

describe('POST /auth/verify-email', () => {
  test('verifies the account once; the same link then says it was used', async () => {
    const { email, cookie } = await register()
    const token = tokenFrom(lastTo(email))

    // No session needed: the link may be opened on another device
    const res = await verify(token)
    assert.equal(res.status, 204)
    const user = await me(cookie)
    assert.equal(user.emailVerified, true)
    assert.equal(user.verificationRequired, false)

    const again = await verify(token)
    assert.equal(again.status, 400)
    assert.equal(again.body.code, 'token_invalid')
  })

  test('an expired link says so and verifies nothing', async () => {
    const { email, cookie, user } = await register()
    const token = tokenFrom(lastTo(email))
    await db.execute({ sql: "UPDATE email_verification_tokens SET expires_at = '2020-01-01T00:00:00Z' WHERE user_id = ?", args: [user.id] })

    const res = await verify(token)
    assert.equal(res.status, 400)
    assert.equal(res.body.code, 'token_expired')
    assert.match(res.body.error, /expired/)
    assert.equal((await me(cookie)).emailVerified, false)
  })

  test('a new link cancels the old one', async () => {
    const { email, cookie } = await register()
    const first = tokenFrom(lastTo(email))
    assert.equal((await request(app).post('/auth/resend-verification').set('Cookie', cookie)).status, 204)
    const second = tokenFrom(lastTo(email))
    assert.notEqual(first, second)

    assert.equal((await verify(first)).body.code, 'token_invalid')
    assert.equal((await verify(second)).status, 204)
  })

  test('a malformed or unknown token is invalid', async () => {
    assert.equal((await request(app).post('/auth/verify-email').send({})).body.code, 'token_invalid')
    assert.equal((await verify('not-a-token')).body.code, 'token_invalid')
  })
})

describe('POST /auth/resend-verification', () => {
  test('needs a session', async () => {
    assert.equal((await request(app).post('/auth/resend-verification')).status, 401)
  })

  test('answers 409 once the email is verified', async () => {
    const { email, cookie } = await register()
    await verify(tokenFrom(lastTo(email)))
    const res = await request(app).post('/auth/resend-verification').set('Cookie', cookie)
    assert.equal(res.status, 409)
  })

  test('is limited per account: once a minute, then 5 a day', async () => {
    const limited = createApp({ authRateLimit: NO_LIMIT, verification })
    const { cookie } = await register(limited)
    const resend = (as = cookie) => request(limited).post('/auth/resend-verification').set('Cookie', as)

    assert.equal((await resend()).status, 204)
    const second = await resend()
    assert.equal(second.status, 429)
    assert.match(second.body.error, /a moment ago/)

    // Another account has its own count
    const other = await register(limited)
    assert.equal((await resend(other.cookie)).status, 204)
  })

  test('the daily limit applies once the per-minute one has passed', async () => {
    const daily = createApp({ authRateLimit: NO_LIMIT, verification, resendLimits: [NO_LIMIT, { limit: 5, windowMs: 86_400_000 }] })
    const { cookie } = await register(daily)
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) statuses.push((await request(daily).post('/auth/resend-verification').set('Cookie', cookie)).status)
    assert.deepEqual(statuses, [204, 204, 204, 204, 204, 429])
  })

  test('stops at the shared email budget', async () => {
    const budget = createCallBudget('verify-test', { day: 1 })
    const capped = createApp({ authRateLimit: NO_LIMIT, verification: { ...verification, budget }, resendLimits: [NO_LIMIT] })
    const { cookie } = await register(capped)
    const res = await request(capped).post('/auth/resend-verification').set('Cookie', cookie)
    assert.equal(res.status, 503)
    assert.match(res.body.error, /tomorrow/)
  })
})

describe('what an unverified account can\'t get', () => {
  async function userWith (state: 'verified' | 'grace' | 'expired' | 'unverified') {
    const { user } = await register()
    const sql = {
      verified: "UPDATE users SET email_verified_at = '2026-12-01T00:00:00Z' WHERE id = ?",
      grace: "UPDATE users SET verify_by = '2999-01-01T00:00:00Z' WHERE id = ?",
      expired: "UPDATE users SET verify_by = '2020-01-01T00:00:00Z' WHERE id = ?",
      unverified: 'SELECT ?'
    }[state]
    await db.execute({ sql, args: [user.id] })
    await db.execute({ sql: "INSERT INTO saved_searches (user_id, filters, unsubscribe_token, last_checked_at) VALUES (?, '{}', ?, '2020-01-01T00:00:00Z')", args: [user.id, `alert-${user.id}`] })
    await db.execute({ sql: "INSERT INTO digest_subscriptions (user_id, frequency, unsubscribe_token, last_sent_at) VALUES (?, 'daily', ?, '2020-01-01T00:00:00Z')", args: [user.id, `digest-${user.id}`] })
    return user.id
  }

  test('alerts and digests go only to verified accounts and those in their grace period', async () => {
    const ids = {
      verified: await userWith('verified'),
      grace: await userWith('grace'),
      expired: await userWith('expired'),
      unverified: await userWith('unverified')
    }
    const now = new Date()
    const alerts = new Set((await SavedSearchModel.due(now)).map((search) => search.userId))
    const digests = new Set((await DigestModel.due(now)).map((subscription) => subscription.userId))
    for (const due of [alerts, digests]) {
      assert.ok(due.has(ids.verified))
      assert.ok(due.has(ids.grace))
      assert.ok(!due.has(ids.expired))
      assert.ok(!due.has(ids.unverified))
    }
  })

  test('GET /auth/me says when the grace period is over', async () => {
    const { cookie, user } = await register()
    await db.execute({ sql: "UPDATE users SET verify_by = '2999-01-01T00:00:00Z' WHERE id = ?", args: [user.id] })
    assert.equal((await me(cookie)).verificationRequired, false)
    await db.execute({ sql: "UPDATE users SET verify_by = '2020-01-01T00:00:00Z' WHERE id = ?", args: [user.id] })
    assert.equal((await me(cookie)).verificationRequired, true)
  })
})

describe('the migration for existing accounts', () => {
  test('gives accounts made before it 14 days, and new ones none', async () => {
    const client = createClient({ url: ':memory:' })
    const dir = new URL('../src/db/migrations/', import.meta.url)
    const files = (await readdir(dir)).filter((file) => file < '024')
    // Every migration before this one, then an account, then the rest
    const earlier = await mkdtemp(join(tmpdir(), 'codehired-migrations-'))
    for (const file of files) await cp(new URL(file, dir), join(earlier, file))
    await runMigrations(client, pathToFileURL(`${earlier}/`))
    await client.execute("INSERT INTO users (email, name, password_hash) VALUES ('old@example.com', 'Old', 'x')")
    await runMigrations(client, dir)
    await rm(earlier, { recursive: true })

    const { rows } = await client.execute("SELECT verify_by, email_verified_at FROM users WHERE email = 'old@example.com'")
    assert.equal(rows[0].email_verified_at, null)
    const days = (Date.parse(String(rows[0].verify_by)) - Date.now()) / 86_400_000
    assert.ok(days > 13.9 && days <= 14, `${days} days`)
    client.close()
  })
})

describe('pnpm verification-emails', () => {
  test('emails each account in its grace period once, a batch at a time, within the budget', async () => {
    // A fresh set: every other account here is verified or has no grace period
    await db.execute('UPDATE users SET verification_sent_at = COALESCE(verification_sent_at, \'2026-01-01T00:00:00Z\')')
    const ids: number[] = []
    for (let i = 0; i < 3; i++) {
      const { user } = await register(createApp({ authRateLimit: NO_LIMIT, verification: null }))
      ids.push(user.id)
    }
    const launch = fakeMailer()
    const mail = { mailer: launch.mailer, siteUrl: SITE, budget: createCallBudget('launch-test', { day: 2 }) }

    const first = await sendLaunchEmails({ mail, limit: 50, log: () => {} })
    assert.deepEqual(first, { sent: 2, failed: 0, left: 1 })
    assert.match(launch.sent[0].text, /Confirm yours by/)

    // Tomorrow's budget sends the last one; nobody gets a second
    const next = await sendLaunchEmails({ mail: { ...mail, budget: null }, limit: 50, log: () => {} })
    assert.deepEqual(next, { sent: 1, failed: 0, left: 0 })
    const again = await sendLaunchEmails({ mail: { ...mail, budget: null }, limit: 50, log: () => {} })
    assert.deepEqual(again, { sent: 0, failed: 0, left: 0 })
    assert.equal(launch.sent.length, 3)

    // The link works like any other
    const token = tokenFrom(launch.sent[0])
    assert.equal((await verify(token)).status, 204)
  })
})
