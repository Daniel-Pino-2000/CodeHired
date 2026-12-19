import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import request from 'supertest'
import { alertLabel, runAlertDigest } from '../src/alerts/digest.js'
import { renderAlertEmail } from '../src/alerts/email.js'
import {
  buildMimeMessage, chooseMailer, createGmailMailer, createResendMailer, encodeHeaderWords, GMAIL_SEND_URL, GMAIL_TOKEN_URL,
  GmailInvalidGrantError, type EmailMessage, type Mailer
} from '../src/alerts/mailer.js'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { createCallBudget } from '../src/ingest/budget.js'
import { MAX_SAVED_SEARCHES } from '../src/schemas/saved-search.js'
import type { Job, SavedSearch } from '../src/types.js'

await runMigrations()
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 } })

let users = 0

async function signUp (name = 'Ana Smith') {
  const email = `alerts${++users}@example.com`
  const res = await request(app).post('/auth/register').send({ email, password: 'correct horse battery', name })
  assert.equal(res.status, 201)
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
  return { email, cookie: cookies.find((cookie) => cookie.startsWith('codehired_session='))!.split(';')[0] }
}

const create = (cookie: string, body: object) => request(app).post('/me/saved-searches').set('Cookie', cookie).send(body)

async function tokenOf (id: number) {
  const { rows } = await db.execute({ sql: 'SELECT unsubscribe_token FROM saved_searches WHERE id = ?', args: [id] })
  return String(rows[0].unsubscribe_token)
}

describe('/me/saved-searches', () => {
  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/saved-searches')).status, 401)
    assert.equal((await request(app).post('/me/saved-searches').send({ filters: { text: 'react' } })).status, 401)
    assert.equal((await request(app).delete('/me/saved-searches/1')).status, 401)
  })

  test('saves the search page filters in a fixed order, without the order or page', async () => {
    const { cookie } = await signUp()
    const res = await create(cookie, { filters: { workplace: 'remote', sort: 'salary', offset: '20', text: ' react ', level: '' } })
    assert.equal(res.status, 201)
    const search = res.body as SavedSearch
    assert.deepEqual(search.filters, { text: 'react', workplace: 'remote' })
    assert.deepEqual(Object.keys(search.filters), ['text', 'workplace'])
    assert.equal(search.frequency, 'daily')
    assert.ok(!('unsubscribeToken' in search))

    const list = await request(app).get('/me/saved-searches').set('Cookie', cookie)
    assert.deepEqual(list.body, { data: [search], total: 1 })
  })

  test('saving the same filters again keeps one alert with the new frequency', async () => {
    const { cookie } = await signUp()
    const first = await create(cookie, { filters: { technology: 'react' } })
    const again = await create(cookie, { filters: { technology: 'react' }, frequency: 'weekly' })
    assert.equal(again.status, 200)
    assert.equal(again.body.id, first.body.id)
    assert.equal(again.body.frequency, 'weekly')
    assert.equal((await request(app).get('/me/saved-searches').set('Cookie', cookie)).body.total, 1)
  })

  test('rejects no filters, invalid filters and unknown frequencies', async () => {
    const { cookie } = await signUp()
    assert.equal((await create(cookie, { filters: {} })).status, 400)
    assert.equal((await create(cookie, { filters: { sort: 'newest', text: '  ' } })).status, 400)
    assert.equal((await create(cookie, { filters: { level: 'wizard' } })).status, 400)
    assert.equal((await create(cookie, { filters: { text: 'react' }, frequency: 'hourly' })).status, 400)
    assert.equal((await create(cookie, {})).status, 400)
  })

  test(`stops at ${MAX_SAVED_SEARCHES} alerts`, async () => {
    const { cookie } = await signUp()
    for (let index = 0; index < MAX_SAVED_SEARCHES; index++) {
      assert.equal((await create(cookie, { filters: { text: `role ${index}` } })).status, 201)
    }
    assert.equal((await create(cookie, { filters: { text: 'one more' } })).status, 409)
    // Saving one that exists is still fine
    assert.equal((await create(cookie, { filters: { text: 'role 0' } })).status, 200)
  })

  test("deletes the user's own alerts only", async () => {
    const ana = await signUp()
    const ben = await signUp('Ben')
    const { body: search } = await create(ana.cookie, { filters: { text: 'react' } })

    assert.equal((await request(app).delete(`/me/saved-searches/${search.id}`).set('Cookie', ben.cookie)).status, 404)
    assert.equal((await request(app).delete('/me/saved-searches/abc').set('Cookie', ana.cookie)).status, 404)
    assert.equal((await request(app).delete(`/me/saved-searches/${search.id}`).set('Cookie', ana.cookie)).status, 204)
    assert.equal((await request(app).delete(`/me/saved-searches/${search.id}`).set('Cookie', ana.cookie)).status, 404)
  })
})

describe('POST /alerts/unsubscribe', () => {
  test('removes the alert with the token, without signing in', async () => {
    const { cookie } = await signUp()
    const { body: search } = await create(cookie, { filters: { text: 'react' } })
    const token = await tokenOf(search.id)

    // Mail clients and link scanners open links: GET changes nothing
    assert.equal((await request(app).get(`/alerts/unsubscribe?token=${token}`)).status, 404)
    assert.equal((await request(app).get('/me/saved-searches').set('Cookie', cookie)).body.total, 1)

    // The one-click request of mail clients (RFC 8058)
    const res = await request(app).post(`/alerts/unsubscribe?token=${token}`)
      .type('form').send('List-Unsubscribe=One-Click')
    assert.equal(res.status, 204)
    assert.equal((await request(app).get('/me/saved-searches').set('Cookie', cookie)).body.total, 0)

    assert.equal((await request(app).post(`/alerts/unsubscribe?token=${token}`)).status, 404)
  })

  test('answers 404 for a missing or unknown token', async () => {
    assert.equal((await request(app).post('/alerts/unsubscribe')).status, 404)
    assert.equal((await request(app).post('/alerts/unsubscribe?token=not-a-token-of-ours-at-all')).status, 404)
  })
})

// The fake mailer of the tests: keeps every message, or fails when told to
function fakeMailer ({ fail = false } = {}) {
  const sent: EmailMessage[] = []
  const mailer: Mailer = {
    async send (message) {
      if (fail) throw new Error('Resend answered 500')
      sent.push(message)
    }
  }
  return { mailer, sent }
}

const HOUR = 60 * 60 * 1000
const iso = (date: Date) => date.toISOString().slice(0, 19) + 'Z'
const SITE = 'https://codehired.example'

async function addJob (id: string, { title, firstSeen, technologies = ['react'], workplace = 'remote' }: { title: string, firstSeen: Date, technologies?: string[], workplace?: string }) {
  await db.execute({
    sql: `
      INSERT INTO jobs (id, source_id, title, company, location, workplace, level, employment_type, technologies,
                        description_text, created_at, first_seen_at)
      VALUES (?, ?, ?, 'Acme', 'Anywhere', ?, 'mid', 'full-time', ?, 'A job', ?, ?)
    `,
    args: [id, id, title, workplace, JSON.stringify(technologies), iso(firstSeen), iso(firstSeen)]
  })
}

// A saved search last checked at `checked`, for a new user
async function addSearch (filters: Record<string, string>, checked: Date, frequency = 'daily') {
  const { cookie, email } = await signUp()
  const { body } = await create(cookie, { filters, frequency })
  await db.execute({ sql: 'UPDATE saved_searches SET last_checked_at = ? WHERE id = ?', args: [iso(checked), body.id] })
  return { id: body.id as number, email }
}

const lastChecked = async (id: number) => {
  const { rows } = await db.execute({ sql: 'SELECT last_checked_at FROM saved_searches WHERE id = ?', args: [id] })
  return rows[0]?.last_checked_at
}

const unlimited = () => createCallBudget('resend-test', {})

describe('runAlertDigest', () => {
  beforeEach(async () => {
    await db.executeMultiple('DELETE FROM saved_searches; DELETE FROM jobs; DELETE FROM api_usage;')
  })

  test('emails each due search the matching jobs first seen since its last check, then moves it on', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    const yesterday = new Date(now.getTime() - 24 * HOUR)
    await addJob('old-react', { title: 'Old React job', firstSeen: new Date(yesterday.getTime() - HOUR) })
    await addJob('new-react', { title: 'New React <job>', firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('new-vue', { title: 'New Vue job', firstSeen: new Date(now.getTime() - HOUR), technologies: ['vue'] })
    const search = await addSearch({ technology: 'react' }, yesterday)
    // The random token can spell a job's words ("Vue", "React"); pin one that does, so the checks below must not read the link as job text (#208)
    await db.execute({ sql: 'UPDATE saved_searches SET unsubscribe_token = ? WHERE id = ?', args: ['VueOld-React-Vue', search.id] })

    const { mailer, sent } = fakeMailer()
    const summary = await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now })

    assert.deepEqual(summary, { due: 1, sent: 1, empty: 0, failed: 0, deferred: 0 })
    assert.equal(sent.length, 1)
    const [email] = sent
    assert.equal(email.to, search.email)
    assert.equal(email.subject, '1 new job for react')
    assert.match(email.html, /New React &lt;job&gt;/)
    // The titles, which have a space: a token (letters, digits, - and _) never does
    assert.doesNotMatch(email.html, /Old React job|New Vue job/)
    assert.match(email.text, /https:\/\/codehired\.example\/jobs\/new-react/)
    const token = await tokenOf(search.id)
    assert.match(email.html, new RegExp(`${SITE}/unsubscribe\\?token=${token}`))
    assert.deepEqual(email.headers, {
      'List-Unsubscribe': `<${SITE}/api/alerts/unsubscribe?token=${token}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    })
    assert.equal(await lastChecked(search.id), iso(now))

    // Nothing new since: no second email, even when run again a day later
    const later = new Date(now.getTime() + 24 * HOUR)
    assert.deepEqual(await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now: later }), { due: 1, sent: 0, empty: 1, failed: 0, deferred: 0 })
    assert.equal(sent.length, 1)
    assert.equal(await lastChecked(search.id), iso(later))
  })

  test('waits a day for daily alerts and a week for weekly ones', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    await addJob('new', { title: 'New job', firstSeen: new Date(now.getTime() - HOUR) })
    const recent = await addSearch({ text: 'job' }, new Date(now.getTime() - 6 * HOUR))
    // A little under a day still counts: runs do not start at the same minute every day
    const almostADay = await addSearch({ text: 'job' }, new Date(now.getTime() - 23.5 * HOUR))
    const weekly = await addSearch({ text: 'job' }, new Date(now.getTime() - 3 * 24 * HOUR), 'weekly')

    const { mailer, sent } = fakeMailer()
    const summary = await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now })
    assert.equal(summary.due, 1)
    assert.deepEqual(sent.map((email) => email.to), [almostADay.email])
    assert.notEqual(await lastChecked(recent.id), iso(now))
    assert.notEqual(await lastChecked(weekly.id), iso(now))
  })

  test('lists at most 10 jobs and links to the search for the rest', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    for (let index = 0; index < 12; index++) {
      await addJob(`job-${index}`, { title: `Job ${index}`, firstSeen: new Date(now.getTime() - (index + 1) * 60_000) })
    }
    await addSearch({ text: 'job', workplace: 'remote' }, new Date(now.getTime() - 24 * HOUR))

    const { mailer, sent } = fakeMailer()
    await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now })
    const [email] = sent
    assert.equal(email.subject, '12 new jobs for "job", remote')
    assert.equal(email.html.match(/<li /g)?.length, 10)
    assert.match(email.text, /See and 2 more: https:\/\/codehired\.example\/search\?text=job&workplace=remote/)
  })

  test('keeps the cursor when the email fails, so the next run retries', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    await addJob('new', { title: 'New job', firstSeen: new Date(now.getTime() - HOUR) })
    const before = new Date(now.getTime() - 24 * HOUR)
    const search = await addSearch({ text: 'job' }, before)

    const summary = await runAlertDigest({ mailer: fakeMailer({ fail: true }).mailer, siteUrl: SITE, budget: unlimited(), now })
    assert.deepEqual(summary, { due: 1, sent: 0, empty: 0, failed: 1, deferred: 0 })
    assert.equal(await lastChecked(search.id), iso(before))
  })

  test('stops the run when the mailer cannot send anything, leaving the rest for the next run', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    await addJob('new', { title: 'New job', firstSeen: new Date(now.getTime() - HOUR) })
    for (let index = 0; index < 3; index++) await addSearch({ text: 'job' }, new Date(now.getTime() - 24 * HOUR))

    let attempts = 0
    const mailer: Mailer = { async send () { attempts++; throw new GmailInvalidGrantError() } }
    const lines: string[] = []
    const summary = await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now, log: (line) => lines.push(line) })
    assert.deepEqual(summary, { due: 3, sent: 0, empty: 0, failed: 1, deferred: 2 })
    assert.equal(attempts, 1)
    assert.match(lines.join('\n'), /invalid_grant.*GMAIL_REFRESH_TOKEN/)
  })

  test('stops at the email quota and leaves the rest for the next run', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    await addJob('new', { title: 'New job', firstSeen: new Date(now.getTime() - HOUR) })
    for (let index = 0; index < 3; index++) await addSearch({ text: 'job' }, new Date(now.getTime() - 24 * HOUR))

    const { mailer, sent } = fakeMailer()
    const budget = createCallBudget('resend', { day: 2 }, { now: () => now })
    const summary = await runAlertDigest({ mailer, siteUrl: SITE, budget, now })
    assert.deepEqual(summary, { due: 3, sent: 2, empty: 0, failed: 0, deferred: 1 })
    assert.equal(sent.length, 2)
  })

  test('a dry run sends nothing and moves no cursor', async () => {
    const now = new Date('2026-12-08T12:00:00Z')
    await addJob('new', { title: 'New job', firstSeen: new Date(now.getTime() - HOUR) })
    const before = new Date(now.getTime() - 24 * HOUR)
    const search = await addSearch({ text: 'job' }, before)
    const empty = await addSearch({ text: 'nothing like it' }, before)

    const { mailer, sent } = fakeMailer()
    const summary = await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now, dryRun: true })
    assert.deepEqual(summary, { due: 2, sent: 1, empty: 1, failed: 0, deferred: 0 })
    assert.equal(sent.length, 0)
    assert.equal(await lastChecked(search.id), iso(before))
    assert.equal(await lastChecked(empty.id), iso(before))
  })
})

describe('alert emails', () => {
  test('describe the search in words', () => {
    assert.equal(alertLabel({ text: 'react dev', technology: 'typescript,node', workplace: 'remote' }), '"react dev", typescript or node, remote')
    assert.equal(alertLabel({ minSalary: '120000', hasSalary: 'true', postedWithin: '7d' }), '$120,000+, with a salary, posted in the last week')
  })

  test('escape what the job and the user wrote', () => {
    const job = { id: 'a"b', title: '<script>', company: 'A & B', location: 'Here', workplace: 'remote' } as Job
    const { html, subject } = renderAlertEmail({
      name: '<Ana>', label: '"x"', jobs: [job], total: 1, searchUrl: `${SITE}/search?text=x`, unsubscribeUrl: `${SITE}/unsubscribe?token=t`, siteUrl: SITE
    })
    assert.equal(subject, '1 new job for "x"')
    assert.doesNotMatch(html, /<script>|<Ana>/)
    assert.match(html, /&lt;script&gt;/)
    assert.match(html, /A &amp; B/)
    assert.match(html, /jobs\/a%22b/)
  })

  test('go through Resend with the key, the sender and the headers', async () => {
    const calls: Array<{ url: string, init: RequestInit }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 })
    }) as unknown as typeof fetch
    const mailer = createResendMailer({ apiKey: 're_test', from: 'CodeHired <alerts@codehired.example>', fetch: fetchImpl })
    await mailer.send({ to: 'ana@example.com', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi', headers: { 'List-Unsubscribe': '<x>' } })

    assert.equal(calls[0].url, 'https://api.resend.com/emails')
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer re_test')
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      from: 'CodeHired <alerts@codehired.example>', to: ['ana@example.com'], subject: 'Hi', html: '<p>Hi</p>', text: 'Hi', headers: { 'List-Unsubscribe': '<x>' }
    })

    const failing = createResendMailer({
      apiKey: 're_test',
      from: 'x@codehired.example',
      fetch: (async () => new Response(JSON.stringify({ message: 'Domain not verified' }), { status: 403 })) as unknown as typeof fetch
    })
    await assert.rejects(failing.send({ to: 'a@example.com', subject: 'x', html: 'x', text: 'x' }), /403: Domain not verified/)
  })
})

// A fake Google: the token endpoint and Gmail's send endpoint, answering what each test tells it
function fakeGoogle ({ token = () => json({ access_token: 'ya29.test', expires_in: 3600 }), send = () => json({ id: 'msg-1' }) }: {
  token?: () => Response
  send?: (call: number) => Response
} = {}) {
  const calls: Array<{ url: string, init: RequestInit }> = []
  let sends = 0
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    if (url === GMAIL_TOKEN_URL) return token()
    if (url === GMAIL_SEND_URL) return send(++sends)
    throw new Error(`unexpected URL ${url}`)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

function json (body: object, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const GMAIL = { clientId: 'client-id', clientSecret: 'client-secret', refreshToken: '1//refresh', from: 'CodeHired <codehired.test@gmail.com>' }
const MESSAGE: EmailMessage = {
  to: 'ana@example.com',
  subject: '2 new jobs for "react", São Paulo',
  html: '<p>Olá ✓</p>',
  text: 'Olá ✓',
  headers: { 'List-Unsubscribe': '<https://codehired.example/api/alerts/unsubscribe?token=t>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
}

// The MIME message a send posted to Gmail, decoded from its base64url `raw`
function postedMime (init: RequestInit) {
  const { raw } = JSON.parse(String(init.body)) as { raw: string }
  assert.match(raw, /^[A-Za-z0-9_-]+$/, 'raw is base64url, without padding')
  return Buffer.from(raw, 'base64url').toString('utf8')
}

// The base64 body of the part with this content type
function partBody (mime: string, type: string) {
  const part = mime.split(/\r\n--codehired-\S+/).find((chunk) => chunk.includes(`Content-Type: ${type}; charset=UTF-8`))!
  return Buffer.from(part.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8')
}

describe('Gmail mailer', () => {
  test('trades the refresh token for an access token, then sends the raw message with it', async () => {
    const { fetchImpl, calls } = fakeGoogle()
    const mailer = createGmailMailer({ ...GMAIL, fetch: fetchImpl })
    await mailer.send(MESSAGE)

    assert.deepEqual(calls.map((call) => call.url), [GMAIL_TOKEN_URL, GMAIL_SEND_URL])
    const tokenRequest = calls[0].init
    assert.equal((tokenRequest.headers as Record<string, string>)['Content-Type'], 'application/x-www-form-urlencoded')
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(tokenRequest.body))), {
      client_id: 'client-id', client_secret: 'client-secret', refresh_token: '1//refresh', grant_type: 'refresh_token'
    })
    assert.equal((calls[1].init.headers as Record<string, string>).Authorization, 'Bearer ya29.test')

    const mime = postedMime(calls[1].init)
    assert.match(mime, /^From: CodeHired <codehired\.test@gmail\.com>\r\n/)
    assert.match(mime, /\r\nTo: ana@example\.com\r\n/)
    assert.match(mime, /\r\nList-Unsubscribe: <https:\/\/codehired\.example\/api\/alerts\/unsubscribe\?token=t>\r\n/)
    assert.match(mime, /\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/)
    assert.match(mime, /\r\nMIME-Version: 1\.0\r\nContent-Type: multipart\/alternative; boundary="codehired-[\w-]+"\r\n/)
    const subject = mime.match(/\r\nSubject: ((?:.*)(?:\r\n .*)*)\r\n/)![1]
    assert.match(subject, /^=\?UTF-8\?B\?/)
    const decoded = subject.split('\r\n ').map((word) => Buffer.from(word.slice(10, -2), 'base64').toString('utf8')).join('')
    assert.equal(decoded, MESSAGE.subject)
    assert.equal(partBody(mime, 'text/plain'), 'Olá ✓')
    assert.equal(partBody(mime, 'text/html'), '<p>Olá ✓</p>')
    // The text part first: mail clients show the last part they can
    assert.ok(mime.indexOf('text/plain') < mime.indexOf('text/html'))

    // The access token is kept for the next email
    await mailer.send(MESSAGE)
    assert.deepEqual(calls.map((call) => call.url), [GMAIL_TOKEN_URL, GMAIL_SEND_URL, GMAIL_SEND_URL])
  })

  test('refreshes the access token once it has run out, or when Gmail answers 401', async () => {
    let clock = 0
    const { fetchImpl, calls } = fakeGoogle({ send: (call) => call === 3 ? json({ error: { message: 'Invalid Credentials' } }, 401) : json({ id: 'x' }) })
    const mailer = createGmailMailer({ ...GMAIL, fetch: fetchImpl, now: () => clock })
    await mailer.send(MESSAGE)
    clock = 3600 * 1000
    await mailer.send(MESSAGE)
    await mailer.send(MESSAGE)
    assert.deepEqual(calls.map((call) => call.url === GMAIL_TOKEN_URL ? 'token' : 'send'), ['token', 'send', 'token', 'send', 'send', 'token', 'send'])
  })

  test('fails with Gmail\'s reason on a 4xx or 5xx, without the token', async () => {
    for (const status of [403, 500]) {
      const { fetchImpl } = fakeGoogle({ send: () => json({ error: { code: status, message: 'Daily user sending limit exceeded.' } }, status) })
      const error = await createGmailMailer({ ...GMAIL, fetch: fetchImpl }).send(MESSAGE).then(() => null, (caught: Error) => caught)
      assert.match(error!.message, new RegExp(`^Gmail answered ${status}: Daily user sending limit exceeded\\.$`))
      assert.doesNotMatch(error!.message, /ya29|refresh|ana@/)
    }
    const { fetchImpl } = fakeGoogle({ token: () => json({ error: 'invalid_client' }, 401) })
    await assert.rejects(createGmailMailer({ ...GMAIL, fetch: fetchImpl }).send(MESSAGE), /^Error: Google's token endpoint answered 401: invalid_client$/)
  })

  test('says clearly when the refresh token stopped working, and asks Google only once', async () => {
    const { fetchImpl, calls } = fakeGoogle({ token: () => json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400) })
    const mailer = createGmailMailer({ ...GMAIL, fetch: fetchImpl })
    await assert.rejects(mailer.send(MESSAGE), (error: Error & { fatal?: boolean }) => {
      assert.ok(error instanceof GmailInvalidGrantError)
      assert.equal(error.fatal, true)
      assert.match(error.message, /invalid_grant/)
      assert.match(error.message, /GMAIL_REFRESH_TOKEN/)
      return true
    })
    await assert.rejects(mailer.send(MESSAGE), GmailInvalidGrantError)
    assert.equal(calls.length, 1)
  })

  test('refuses a line break in a header, which could add headers of its own', () => {
    assert.throws(() => buildMimeMessage(GMAIL.from, { ...MESSAGE, to: 'a@example.com\r\nBcc: b@example.com' }), /line break/)
    assert.throws(() => buildMimeMessage(GMAIL.from, { ...MESSAGE, subject: 'Hi\nBcc: b@example.com' }), /line break/)
  })

  test('keeps ASCII subjects as they are and splits long UTF-8 ones into short encoded words', () => {
    assert.equal(encodeHeaderWords('3 new jobs for react'), '3 new jobs for react')
    const long = 'Développeur '.repeat(12)
    const words = encodeHeaderWords(long).split('\r\n ')
    assert.ok(words.length > 1)
    for (const word of words) assert.ok(word.length <= 75, word)
    assert.equal(words.map((word) => Buffer.from(word.slice(10, -2), 'base64').toString('utf8')).join(''), long)
  })
})

describe('chooseMailer', () => {
  const gmail = { GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'token' }

  test('picks Gmail when its three settings are set, else Resend', () => {
    assert.equal(chooseMailer({ ...gmail, RESEND_API_KEY: 're_x', FROM: 'x' }).provider, 'gmail')
    assert.equal(chooseMailer({ RESEND_API_KEY: 're_x', FROM: 'x' }).provider, 'resend')
    assert.equal(chooseMailer({ GMAIL_CLIENT_ID: 'id', RESEND_API_KEY: 're_x', FROM: 'x' }).provider, 'resend')
  })

  test('names what is missing', () => {
    assert.deepEqual(chooseMailer({}), {
      provider: null, missing: ['GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN (or RESEND_API_KEY)', 'ALERTS_FROM']
    })
    assert.deepEqual(chooseMailer({ GMAIL_CLIENT_ID: 'id', FROM: 'x' }), { provider: null, missing: ['GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'] })
    assert.deepEqual(chooseMailer(gmail), { provider: null, missing: ['ALERTS_FROM'] })
  })
})
