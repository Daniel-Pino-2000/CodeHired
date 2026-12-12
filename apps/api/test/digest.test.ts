import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, test } from 'node:test'
import request from 'supertest'
import type { EmailMessage, Mailer } from '../src/alerts/mailer.js'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { renderDigestEmail } from '../src/digest/email.js'
import { prepareDigests, sendDigests } from '../src/digest/job.js'
import { createCallBudget } from '../src/ingest/budget.js'
import type { DigestJob, DigestResponse, Level, Workplace } from '../src/types.js'
import type { FitCandidate } from '../src/utils/fit.js'
import { decide, findingsFor, type Requirement } from '../src/utils/requirements.js'

interface FitCheckVector {
  name: string
  candidate: FitCandidate
  score: number | null
  workplaceMismatch: string | null
  requirements: Requirement[]
  expected: { candidate: string[], verdict: string, reasons: string[] }
}

// The cases the agent's Python rules are tested with too (apps/agent/tests/test_fit_check_vectors.py)
const VECTORS = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fit-check-vectors.json', import.meta.url), 'utf8')
) as FitCheckVector[]

describe('the requirements check', () => {
  test('has shared cases to check', () => {
    assert.ok(VECTORS.length >= 10)
  })

  for (const { name, candidate, score, workplaceMismatch, requirements, expected } of VECTORS) {
    test(`gives what the agent gives: ${name}`, () => {
      const findings = findingsFor(requirements, candidate)
      const { verdict, reasons } = decide(score, findings, workplaceMismatch)
      assert.deepEqual({ candidate: findings.map((finding) => finding.candidate), verdict, reasons }, expected)
    })
  }
})

await runMigrations()
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 } })

const HOUR = 60 * 60 * 1000
const iso = (date: Date) => date.toISOString().slice(0, 19) + 'Z'
const SITE = 'https://codehired.example'

let users = 0

interface ProfileInput { skills?: string[], desiredLevels?: Level[], desiredWorkplaces?: Workplace[] }

async function signUp (profile: ProfileInput = { skills: ['python', 'django'], desiredLevels: ['senior'], desiredWorkplaces: ['remote'] }) {
  const email = `digest${++users}@example.com`
  const res = await request(app).post('/auth/register').send({ email, password: 'correct horse battery', name: 'Ana <Smith>' })
  assert.equal(res.status, 201)
  const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
    .find((value) => value.startsWith('codehired_session='))!.split(';')[0]
  assert.equal((await request(app).put('/me/profile').set('Cookie', cookie).send(profile)).status, 200)
  return { email, cookie, id: Number(res.body.user.id) }
}

async function addJob (id: string, { firstSeen, title = 'Senior Python Engineer', technologies = ['python', 'django'], workplace = 'remote', level = 'senior' }: { firstSeen: Date, title?: string, technologies?: string[], workplace?: string, level?: string }) {
  await db.execute({
    sql: `
      INSERT INTO jobs (id, source_id, title, company, location, workplace, level, employment_type, technologies,
                        description_text, created_at, first_seen_at)
      VALUES (?, ?, ?, 'Acme', 'Remote', ?, ?, 'full-time', ?, 'A job', ?, ?)
    `,
    args: [id, id, title, workplace, level, JSON.stringify(technologies), iso(firstSeen), iso(firstSeen)]
  })
}

const requirement = (category: string, text: string, quote: string, years: number | null = null) =>
  ({ category, requirement: text, quote, required: true, years })

// The agent's reading of a posting (#151), as RequirementsStore stores it
async function addReading (jobId: string, requirements: Requirement[], extractedAt: Date) {
  const findings = {
    job_id: jobId,
    description_hash: 'hash',
    prompt_version: 'v',
    model: 'scripted',
    requirements,
    not_stated: [],
    unquoted_findings: 0,
    input_tokens: 100,
    output_tokens: 10,
    extracted_at: iso(extractedAt)
  }
  await db.execute({
    sql: `INSERT INTO agent_job_requirements (job_id, description_hash, prompt_version, model, findings, extracted_at)
          VALUES (?, 'hash', 'v', 'scripted', ?, ?)`,
    args: [jobId, JSON.stringify(findings), extractedAt.getTime() / 1000]
  })
}

const OFFICE = requirement('office_days', 'Three office days a week', 'You will work from our Denver office three days a week.')
const CLEARANCE = requirement('clearance', 'Active secret clearance', 'Candidates must hold an active Secret clearance.')

function fakeMailer ({ fail = false } = {}) {
  const sent: EmailMessage[] = []
  const mailer: Mailer = {
    async send (message) {
      if (fail) throw new Error('Gmail answered 500')
      sent.push(message)
    }
  }
  return { mailer, sent }
}

const unlimited = () => createCallBudget('gmail-test', {})

async function subscribe (cookie: string, frequency = 'daily') {
  return request(app).put('/me/digest').set('Cookie', cookie).send({ frequency })
}

async function setLastSent (userId: number, date: Date) {
  await db.execute({ sql: 'UPDATE digest_subscriptions SET last_sent_at = ? WHERE user_id = ?', args: [iso(date), userId] })
}

const digestsOf = async (userId: number) =>
  (await db.execute({ sql: 'SELECT day, status, job_ids FROM digests WHERE user_id = ? ORDER BY id', args: [userId] })).rows
    .map((row) => ({ day: String(row.day), status: String(row.status), jobIds: JSON.parse(String(row.job_ids)) as string[] }))

const ids = (jobs: DigestJob[]) => jobs.map(({ id }) => id)

beforeEach(async () => {
  await db.executeMultiple('DELETE FROM digests; DELETE FROM digest_subscriptions; DELETE FROM jobs; DELETE FROM agent_job_requirements; DELETE FROM api_usage;')
})

describe('GET /me/today', () => {
  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/today')).status, 401)
  })

  test('asks for skills while the profile has none', async () => {
    const { cookie } = await signUp({})
    const res = await request(app).get('/me/today').set('Cookie', cookie)
    assert.equal(res.status, 200)
    assert.equal(res.body.needsSkills, true)
    assert.deepEqual(res.body.worthApplying, [])
  })

  test('sorts the last day\'s new jobs by what their stored requirements say about the profile', async () => {
    const now = new Date()
    const { cookie } = await signUp()
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('office', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('old', { firstSeen: new Date(now.getTime() - 30 * HOUR) })
    await addJob('vue', { firstSeen: new Date(now.getTime() - HOUR), technologies: ['vue'] })
    await addReading('good', [CLEARANCE], now)
    await addReading('office', [OFFICE], now)

    const res = await request(app).get('/me/today').set('Cookie', cookie)
    assert.equal(res.status, 200)
    const digest = res.body as DigestResponse
    assert.equal(digest.needsSkills, false)
    assert.equal(digest.total, 3)
    assert.deepEqual(ids(digest.worthApplying), ['good'])
    assert.equal(digest.worthApplying[0].verdict, 'strong')
    assert.equal(digest.worthApplying[0].why, 'Strong fit (100/100): uses Python, Django.')
    assert.deepEqual(digest.worthApplying[0].toCheck, [{ category: 'clearance', requirement: CLEARANCE.requirement, quote: CLEARANCE.quote }])
    assert.deepEqual(ids(digest.ruledOut), ['office'])
    assert.equal(digest.ruledOut[0].verdict, 'not_a_fit')
    assert.equal(digest.ruledOut[0].ruledOutBy?.quote, OFFICE.quote)
    assert.deepEqual(ids(digest.notChecked), ['unread'])
    assert.equal(digest.notChecked[0].verdict, null)

    // The last week takes in the older job too
    const week = await request(app).get('/me/today?days=7').set('Cookie', cookie)
    assert.equal(week.body.total, 4)
    assert.equal((await request(app).get('/me/today?days=3').set('Cookie', cookie)).status, 400)
  })

  test('ignores readings past the agent\'s 30 days and ones it can\'t read', async () => {
    const now = new Date()
    const { cookie } = await signUp()
    await addJob('stale', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('broken', { firstSeen: new Date(now.getTime() - HOUR) })
    await addReading('stale', [OFFICE], new Date(now.getTime() - 31 * 24 * HOUR))
    await db.execute({
      sql: "INSERT INTO agent_job_requirements (job_id, description_hash, prompt_version, model, findings, extracted_at) VALUES ('broken', 'h', 'v', 'm', '{not json', ?)",
      args: [now.getTime() / 1000]
    })

    const digest = (await request(app).get('/me/today').set('Cookie', cookie)).body as DigestResponse
    assert.deepEqual(ids(digest.notChecked).sort(), ['broken', 'stale'])
    assert.deepEqual(digest.ruledOut, [])
  })
})

describe('/me/digest', () => {
  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/digest')).status, 401)
    assert.equal((await request(app).put('/me/digest').send({ frequency: 'daily' })).status, 401)
  })

  test('is off until the user turns it on, and can be turned off again', async () => {
    const { cookie } = await signUp()
    assert.deepEqual((await request(app).get('/me/digest').set('Cookie', cookie)).body, { frequency: 'off' })
    assert.deepEqual((await subscribe(cookie, 'weekly')).body, { frequency: 'weekly' })
    assert.deepEqual((await request(app).get('/me/digest').set('Cookie', cookie)).body, { frequency: 'weekly' })
    await subscribe(cookie, 'daily')
    assert.deepEqual((await request(app).get('/me/digest').set('Cookie', cookie)).body, { frequency: 'daily' })
    await subscribe(cookie, 'off')
    assert.deepEqual((await request(app).get('/me/digest').set('Cookie', cookie)).body, { frequency: 'off' })
    assert.equal((await subscribe(cookie, 'hourly')).status, 400)
  })

  test('the email\'s link turns it off without signing in, once', async () => {
    const { cookie, id } = await signUp()
    await subscribe(cookie)
    const { rows } = await db.execute({ sql: 'SELECT unsubscribe_token FROM digest_subscriptions WHERE user_id = ?', args: [id] })
    const token = String(rows[0].unsubscribe_token)

    const res = await request(app).post(`/digest/unsubscribe?token=${token}`).type('form').send('List-Unsubscribe=One-Click')
    assert.equal(res.status, 204)
    assert.deepEqual((await request(app).get('/me/digest').set('Cookie', cookie)).body, { frequency: 'off' })
    assert.equal((await request(app).post(`/digest/unsubscribe?token=${token}`)).status, 404)
    assert.equal((await request(app).post('/digest/unsubscribe')).status, 404)
  })
})

describe('the digest job', () => {
  const now = new Date('2026-12-11T00:17:00Z')
  const yesterday = new Date(now.getTime() - 24 * HOUR)

  async function subscriber (profile?: ProfileInput, frequency = 'daily') {
    const user = await signUp(profile)
    await subscribe(user.cookie, frequency)
    await setLastSent(user.id, yesterday)
    return user
  }

  test('sends nothing to users who didn\'t turn it on', async () => {
    await signUp()
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR) })
    assert.deepEqual(await prepareDigests({ now }), { due: 0, pending: 0, empty: 0 })
    const { mailer, sent } = fakeMailer()
    await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })
    assert.equal(sent.length, 0)
  })

  test('shortlists, then emails the checked digest once, and moves the cursor', async () => {
    const user = await subscriber()
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR), title: 'Python <Engineer>' })
    await addJob('office', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('before', { firstSeen: new Date(yesterday.getTime() - HOUR) })

    assert.deepEqual(await prepareDigests({ now }), { due: 1, pending: 1, empty: 0 })
    const [row] = await digestsOf(user.id)
    assert.equal(row.status, 'pending')
    assert.equal(row.day, '2026-12-11')
    assert.deepEqual([...row.jobIds].sort(), ['good', 'office', 'unread'])

    // The agent's step (digest-read) reads two of them in between
    await addReading('good', [CLEARANCE], now)
    await addReading('office', [OFFICE], now)

    const { mailer, sent } = fakeMailer()
    const summary = await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })
    assert.deepEqual(summary, { expired: 0, sent: 1, empty: 0, failed: 0, deferred: 0 })
    assert.equal(sent.length, 1)
    const [email] = sent
    assert.equal(email.to, user.email)
    assert.equal(email.subject, '1 new job worth applying to')
    assert.match(email.html, /Ana &lt;Smith&gt;/)
    assert.match(email.html, /Python &lt;Engineer&gt;/)
    assert.match(email.html, /Looks good, but\.\.\./)
    assert.ok(email.text.includes(`The posting says: "${OFFICE.quote}"`))
    assert.ok(email.text.includes(`Check first: "${CLEARANCE.quote}"`))
    // No ruled-out job sits among the ones worth applying to
    const worth = email.text.split('LOOKS GOOD, BUT...')[0]
    assert.ok(!worth.includes('/jobs/office'))
    assert.doesNotMatch(email.text, /\/jobs\/before/)
    const { rows } = await db.execute({ sql: 'SELECT unsubscribe_token, last_sent_at FROM digest_subscriptions WHERE user_id = ?', args: [user.id] })
    const token = String(rows[0].unsubscribe_token)
    assert.match(email.html, new RegExp(`${SITE}/unsubscribe\\?digest=${token}`))
    assert.deepEqual(email.headers, {
      'List-Unsubscribe': `<${SITE}/api/digest/unsubscribe?token=${token}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
    })
    assert.equal(rows[0].last_sent_at, iso(now))
    assert.equal((await digestsOf(user.id))[0].status, 'sent')

    // A rerun the same day (every 6 hours) makes and sends nothing more
    const later = new Date(now.getTime() + 6 * HOUR)
    assert.deepEqual(await prepareDigests({ now: later }), { due: 0, pending: 0, empty: 0 })
    await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now: later })
    assert.equal(sent.length, 1)
  })

  test('a day with nothing new is checked and sends nothing', async () => {
    const user = await subscriber()
    await addJob('vue', { firstSeen: new Date(now.getTime() - HOUR), technologies: ['vue'] })
    assert.deepEqual(await prepareDigests({ now }), { due: 1, pending: 0, empty: 1 })
    assert.equal((await digestsOf(user.id))[0].status, 'empty')
    const { mailer, sent } = fakeMailer()
    await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })
    assert.equal(sent.length, 0)
  })

  test('nothing worth sending: every shortlisted job is a poor fit', async () => {
    const user = await subscriber()
    // Uses one skill of the profile's, but is a junior on-site job: a low score
    await addJob('poor', { firstSeen: new Date(now.getTime() - HOUR), technologies: ['python', 'java', 'go', 'rust'], level: 'junior', workplace: 'onsite' })
    await prepareDigests({ now })
    const { mailer, sent } = fakeMailer()
    assert.equal((await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })).empty, 1)
    assert.equal(sent.length, 0)
    assert.equal((await digestsOf(user.id))[0].status, 'empty')
  })

  test('weekly subscribers get one a week', async () => {
    const user = await subscriber(undefined, 'weekly')
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR) })
    assert.equal((await prepareDigests({ now })).due, 0)
    await setLastSent(user.id, new Date(now.getTime() - 7 * 24 * HOUR))
    assert.equal((await prepareDigests({ now })).pending, 1)
  })

  test('a failed send stays pending for the next run that day; an unsent day expires', async () => {
    const user = await subscriber()
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    await prepareDigests({ now })

    const failing = fakeMailer({ fail: true })
    const lines: string[] = []
    const summary = await sendDigests({ mailer: failing.mailer, siteUrl: SITE, budget: unlimited(), now, log: (line) => lines.push(line) })
    assert.equal(summary.failed, 1)
    assert.equal((await digestsOf(user.id))[0].status, 'pending')
    assert.ok(lines.some((line) => line.includes('Gmail answered 500')))

    // The next day: yesterday's row expires, and the new digest starts from the same cursor
    const tomorrow = new Date(now.getTime() + 24 * HOUR)
    await prepareDigests({ now: tomorrow })
    const { mailer, sent } = fakeMailer()
    const next = await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now: tomorrow })
    assert.equal(next.expired, 1)
    assert.equal(next.sent, 1)
    assert.match(sent[0].text, /\/jobs\/unread/)
    assert.deepEqual((await digestsOf(user.id)).map(({ status }) => status), ['expired', 'sent'])
  })

  test('stops at the email quota and leaves the rest pending', async () => {
    await subscriber()
    await subscriber()
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    await prepareDigests({ now })

    const budget = createCallBudget('gmail-quota-test', { day: 1 }, { now: () => now })
    const { mailer, sent } = fakeMailer()
    const summary = await sendDigests({ mailer, siteUrl: SITE, budget, now })
    assert.deepEqual(summary, { expired: 0, sent: 1, empty: 0, failed: 0, deferred: 1 })
    assert.equal(sent.length, 1)
  })

  test('a dry run saves nothing', async () => {
    const user = await subscriber()
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    assert.deepEqual(await prepareDigests({ now, dryRun: true }), { due: 1, pending: 1, empty: 0 })
    assert.deepEqual(await digestsOf(user.id), [])
  })

  test('deleting the account deletes its digests and subscription', async () => {
    const user = await subscriber()
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    await prepareDigests({ now })
    const res = await request(app).delete('/me').set('Cookie', user.cookie).send({ password: 'correct horse battery' })
    assert.equal(res.status, 204)
    assert.deepEqual(await digestsOf(user.id), [])
    const { rows } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM digest_subscriptions WHERE user_id = ?', args: [user.id] })
    assert.equal(rows[0].n, 0)
  })
})

describe('the digest email', () => {
  test('escapes the quotes, which come from third-party postings', () => {
    const job = {
      id: 'j1', title: 'Engineer', company: 'Acme', location: 'Remote', workplace: 'remote',
      verdict: 'strong', why: 'Strong fit.', ruledOutBy: null,
      toCheck: [{ category: 'clearance', requirement: 'x', quote: '<script>alert(1)</script>' }]
    } as unknown as DigestJob
    const email = renderDigestEmail({
      name: 'Ana',
      digest: { worthApplying: [job], ruledOut: [], notChecked: [], total: 1 },
      siteUrl: SITE,
      unsubscribeUrl: `${SITE}/unsubscribe?digest=t`
    })
    assert.doesNotMatch(email.html, /<script>/)
    assert.match(email.html, /&lt;script&gt;/)
  })
})
