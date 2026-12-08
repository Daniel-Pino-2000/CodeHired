import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import request from 'supertest'
import { alertLabel, runAlertDigest } from '../src/alerts/digest.js'
import { renderAlertEmail } from '../src/alerts/email.js'
import { createResendMailer, type EmailMessage, type Mailer } from '../src/alerts/mailer.js'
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

    const { mailer, sent } = fakeMailer()
    const summary = await runAlertDigest({ mailer, siteUrl: SITE, budget: unlimited(), now })

    assert.deepEqual(summary, { due: 1, sent: 1, empty: 0, failed: 0, deferred: 0 })
    assert.equal(sent.length, 1)
    const [email] = sent
    assert.equal(email.to, search.email)
    assert.equal(email.subject, '1 new job for react')
    assert.match(email.html, /New React &lt;job&gt;/)
    assert.doesNotMatch(email.html, /Old React|Vue/)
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
