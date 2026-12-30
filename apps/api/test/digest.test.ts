import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, test } from 'node:test'
import request from 'supertest'
import type { EmailMessage, Mailer } from '../src/alerts/mailer.js'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { renderDigestEmail } from '../src/digest/email.js'
import { digestUrls, prepareDigests, sendDigests } from '../src/digest/job.js'
import { createCallBudget } from '../src/ingest/budget.js'
import type { DigestJob, DigestResponse, Level, WorkAuthorization, Workplace } from '../src/types.js'
import { NOT_READ, type Education } from '../src/utils/degrees.js'
import type { FitCandidate } from '../src/utils/fit.js'
import { acceptedInstead, decide, findingsFor, judge, labelFor, type Place, type Requirement } from '../src/utils/requirements.js'

interface FitCheckVector {
  name: string
  candidate: FitCandidate
  score: number | null
  workplaceMismatch: string | null
  levelMismatch?: string
  requirements: Requirement[]
  job?: { title: string, technologies: string[], description: string }
  // The degrees of the reviewed resume (#362)
  education?: Education
  // `leftOut`: the job's technologies that are no gap, since the posting accepts another one (#357).
  // `asked`: the findings as shown, with the degrees that are one requirement as one (#362)
  expected: { candidate: string[], verdict: string, label: string, reasons: string[], leftOut?: string[], asked?: string[], shown?: Array<string | null> }
  // Where the job is by its listing, for the cases that compare it (#358). `shown`: the user's side of
  // each requirement, or what they can add to have one
  place?: Place
}

// The cases the agent's Python rules are tested with too (apps/agent/tests/test_fit_check_vectors.py)
const VECTORS = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fit-check-vectors.json', import.meta.url), 'utf8')
) as FitCheckVector[]

const TODAY = new Date('2026-12-29T12:00:00Z')

describe('the requirements check', () => {
  test('has shared cases to check', () => {
    assert.ok(VECTORS.length >= 10)
  })

  test('a slash is a choice only between named technologies (#242)', () => {
    const skill = (text: string): Requirement => ({ category: 'required_skill', requirement: text, quote: text, required: true, years: null })
    const having = (...skills: string[]): FitCandidate => ({ skills, levels: [], workplaces: [] })
    assert.equal(judge(skill('AWS, Terraform, and modern observability and CI/CD tooling'), having('aws')), 'gap')
    assert.equal(judge(skill('AWS, Terraform, and modern observability and CI/CD tooling'), having('aws', 'terraform')), 'meets')
    assert.equal(judge(skill('Python and PL/SQL'), having('python')), 'gap')
    assert.equal(judge(skill('Python and A/B testing with SQL'), having('python')), 'gap')
    assert.equal(judge(skill('React/Vue'), having('react')), 'meets')
    assert.equal(judge(skill('React / Vue'), having('vue')), 'meets')
    assert.equal(judge(skill('AWS/GCP'), having('python')), 'gap')
    assert.equal(judge(skill('React and CI/CD'), having('react')), 'meets')
    assert.equal(judge(skill('React, Terraform, CI/CD'), having('react')), 'gap')
    assert.equal(judge(skill('Python or Go'), having('python')), 'meets')
  })

  for (const { name, candidate, score, workplaceMismatch, levelMismatch, requirements, job, place = null, education = NOT_READ, expected } of VECTORS) {
    test(`gives what the agent gives: ${name}`, () => {
      const findings = findingsFor(requirements, candidate, education, TODAY, place)
      const { verdict, reasons } = decide(score, findings, workplaceMismatch, levelMismatch)
      assert.deepEqual({ candidate: findings.map((finding) => finding.candidate), verdict, label: labelFor(verdict, score, findings), reasons, ...(job && { leftOut: acceptedInstead(job, findings, candidate) }), ...(expected.asked && { asked: findings.map((finding) => finding.requirement) }), ...(expected.shown && { shown: findings.map(({ compared, needs }) => compared?.text ?? needs) }) }, expected)
    })
  }
})

await runMigrations()
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 } })

const HOUR = 60 * 60 * 1000
const iso = (date: Date) => date.toISOString().slice(0, 19) + 'Z'
const SITE = 'https://codehired.example'

let users = 0

interface ProfileInput { skills?: string[], desiredLevels?: Level[], desiredWorkplaces?: Workplace[], location?: string, yearsOfExperience?: number, otherSkills?: string[], workAuthorization?: WorkAuthorization }

async function signUp (profile: ProfileInput = { skills: ['python', 'django'], desiredLevels: ['senior'], desiredWorkplaces: ['remote'] }) {
  const email = `digest${++users}@example.com`
  const res = await request(app).post('/auth/register').send({ email, password: 'correct horse battery', name: 'Ana <Smith>' })
  assert.equal(res.status, 201)
  const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
    .find((value) => value.startsWith('codehired_session='))!.split(';')[0]
  assert.equal((await request(app).put('/me/profile').set('Cookie', cookie).send(profile)).status, 200)
  return { email, cookie, id: Number(res.body.user.id) }
}

async function addJob (id: string, { firstSeen, title = 'Senior Python Engineer', technologies = ['python', 'django'], workplace = 'remote', level = 'senior', description = 'A job' }: { firstSeen: Date, title?: string, technologies?: string[], workplace?: string, level?: string, description?: string }) {
  await db.execute({
    sql: `
      INSERT INTO jobs (id, source_id, title, company, location, workplace, level, employment_type, technologies,
                        description_text, created_at, first_seen_at)
      VALUES (?, ?, ?, 'Acme', 'Remote', ?, ?, 'full-time', ?, ?, ?, ?)
    `,
    args: [id, id, title, workplace, level, JSON.stringify(technologies), description, iso(firstSeen), iso(firstSeen)]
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

async function saveSearch (cookie: string, filters: Record<string, string>) {
  const res = await request(app).post('/me/saved-searches').set('Cookie', cookie).send({ filters })
  assert.equal(res.status, 201)
}

// The rows the digest's suggested saves are, as the agent reads them
const pendingSaves = async (userId: number) =>
  (await db.execute({ sql: 'SELECT id, session_key, application, summary, used_at FROM agent_pending_actions WHERE user_id = ? ORDER BY id', args: [userId] })).rows
    .map((row) => ({ id: String(row.id), sessionKey: String(row.session_key), application: JSON.parse(String(row.application)) as unknown, summary: String(row.summary) }))

async function setLastSent (userId: number, date: Date) {
  await db.execute({ sql: 'UPDATE digest_subscriptions SET last_sent_at = ? WHERE user_id = ?', args: [iso(date), userId] })
}

const digestsOf = async (userId: number) =>
  (await db.execute({ sql: 'SELECT day, status, job_ids FROM digests WHERE user_id = ? ORDER BY id', args: [userId] })).rows
    .map((row) => ({ day: String(row.day), status: String(row.status), jobIds: JSON.parse(String(row.job_ids)) as string[] }))

const ids = (jobs: DigestJob[]) => jobs.map(({ id }) => id)

beforeEach(async () => {
  await db.executeMultiple(`
    DELETE FROM digests; DELETE FROM digest_subscriptions; DELETE FROM applications; DELETE FROM saved_searches;
    DELETE FROM agent_pending_actions; DELETE FROM jobs; DELETE FROM agent_job_requirements; DELETE FROM api_usage;
  `)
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

  test('a required language the profile can\'t answer is to check, never "nothing rules you out" (#319)', async () => {
    const now = new Date()
    const { cookie } = await signUp()
    await addJob('french', { firstSeen: new Date(now.getTime() - HOUR) })
    const french = requirement('other', 'Fluent French', 'Mandatory: Fluent French speaker.')
    await addReading('french', [french, requirement('salary', '$90,000', 'The salary is $90,000 a year.')], now)

    const { worthApplying: [job] } = (await request(app).get('/me/today').set('Cookie', cookie)).body as DigestResponse
    assert.equal(job.verdict, 'strong')
    assert.equal(job.why, 'Strong fit, if you meet these (100/100): uses Python, Django.')
    assert.deepEqual(job.toCheck, [{ category: 'other', requirement: french.requirement, quote: french.quote }])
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
    assert.equal(digest.worthApplying[0].why, 'Strong fit, if you meet these (100/100): uses Python, Django.')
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

  test('a read posting is scored without the skills it accepts another one for, as in the fit check (#357)', async () => {
    const now = new Date()
    const { cookie } = await signUp()
    const line = 'Experience with Django, Flask or FastAPI.'
    const posting = { firstSeen: new Date(now.getTime() - HOUR), title: 'Senior Engineer', technologies: ['python', 'django', 'flask', 'fastapi', 'aws'], description: `Python and AWS. ${line}` }
    await addJob('read', posting)
    await addJob('unread', posting)
    await addReading('read', [requirement('required_skill', 'Django, Flask or FastAPI', line)], now)

    const digest = (await request(app).get('/me/today').set('Cookie', cookie)).body as DigestResponse
    assert.deepEqual(ids(digest.worthApplying), ['read'])
    assert.deepEqual(digest.worthApplying[0].fit.missingSkills, ['aws'])
    assert.equal(digest.worthApplying[0].why, 'Strong fit (77/100): uses Python, Django; also asks for AWS.')
    // Not read yet: every technology counts, as on the job lists
    assert.deepEqual(digest.notChecked[0].fit.missingSkills, ['flask', 'fastapi', 'aws'])
    assert.equal(digest.notChecked[0].fit.score, 58)
  })

  test('a degree is compared with the resume the user reviewed (#362)', async () => {
    const now = new Date()
    const { cookie, id } = await signUp()
    await addJob('bachelors', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('masters', { firstSeen: new Date(now.getTime() - HOUR) })
    const bachelors = requirement('experience', "Bachelor's degree in Computer Science", "Bachelor's degree in Computer Science required.")
    const masters = requirement('experience', "Master's degree", "Master's degree required.")
    const later = requirement('other', 'Epic certification', 'Epic certification within the first year of employment.')
    await addReading('bachelors', [bachelors, later], now)
    await addReading('masters', [masters], now)
    const today = async () => (await request(app).get('/me/today').set('Cookie', cookie)).body as DigestResponse
    const checksOf = (digest: DigestResponse) => digest.worthApplying.map((job) => [job.id, job.toCheck.map((check) => check.requirement)])

    // No resume, then one that isn't reviewed: nothing to compare with. A certification to earn once
    // hired is never one to check
    const unread = [['bachelors', [bachelors.requirement]], ['masters', [masters.requirement]]]
    assert.deepEqual(checksOf(await today()).sort(), unread)
    const uploadedAt = iso(now)
    await db.execute({
      sql: `INSERT INTO resumes (user_id, blob_pathname, file_name, content_type, size_bytes, text, text_truncated, uploaded_at)
            VALUES (?, 'p', 'cv.pdf', 'application/pdf', 1, 'BS in Computer Science', 0, ?)`,
      args: [id, uploadedAt]
    })
    assert.deepEqual(checksOf(await today()).sort(), unread)

    const education = [{ id: 'e1', school: 'State University', degree: 'BS in Computer Science', start: '', end: '2019', details: [] }]
    const data = JSON.stringify({ name: 'Ana', headline: '', summary: [], experience: [], education, skills: [], sections: [] })
    await db.execute({ sql: 'INSERT INTO resume_structures (user_id, uploaded_at, data) VALUES (?, ?, ?)', args: [id, uploadedAt, data] })
    const reviewed = await today()
    assert.deepEqual(checksOf(reviewed), [['bachelors', []]])
    assert.deepEqual(reviewed.ruledOut.map((job) => job.ruledOutBy?.requirement), [masters.requirement])

    // A resume that can't be read leaves the degree to check, and the digest still answers
    await db.execute({ sql: "UPDATE resume_structures SET data = '{' WHERE user_id = ?", args: [id] })
    assert.deepEqual(checksOf(await today()).sort(), unread)
  })

  test('narrows the new jobs to the ones that match a saved search, when there are any', async () => {
    const now = new Date()
    const { cookie } = await signUp()
    const firstSeen = new Date(now.getTime() - HOUR)
    await addJob('remote-senior', { firstSeen })
    await addJob('hybrid-senior', { firstSeen, workplace: 'hybrid' })
    await addJob('remote-staff', { firstSeen, level: 'staff' })
    // Matches both searches: listed once
    await addJob('hybrid-staff', { firstSeen, workplace: 'hybrid', level: 'staff' })
    // Matches a search, but uses none of the profile's skills
    await addJob('hybrid-vue', { firstSeen, workplace: 'hybrid', technologies: ['vue'] })

    const before = (await request(app).get('/me/today').set('Cookie', cookie)).body as DigestResponse
    assert.equal(before.savedSearches, 0)
    assert.equal(before.total, 4)

    await saveSearch(cookie, { workplace: 'hybrid' })
    await saveSearch(cookie, { level: 'staff' })
    const digest = (await request(app).get('/me/today').set('Cookie', cookie)).body as DigestResponse
    assert.equal(digest.savedSearches, 2)
    assert.equal(digest.total, 3)
    const listed = [...digest.worthApplying, ...digest.ruledOut, ...digest.notChecked]
    assert.deepEqual(ids(listed).sort(), ['hybrid-senior', 'hybrid-staff', 'remote-staff'])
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

  test('shortlists only the new jobs that match one of the subscriber\'s saved searches', async () => {
    const user = await subscriber()
    await saveSearch(user.cookie, { workplace: 'hybrid' })
    await addJob('remote', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('hybrid', { firstSeen: new Date(now.getTime() - HOUR), workplace: 'hybrid' })
    assert.deepEqual(await prepareDigests({ now }), { due: 1, pending: 1, empty: 0 })
    assert.deepEqual((await digestsOf(user.id))[0].jobIds, ['hybrid'])
  })

  // GET /me/today reads the real clock, so these run the job at the real time too
  async function subscriberNow (at: Date, profile?: ProfileInput) {
    const user = await subscriber(profile)
    await setLastSent(user.id, new Date(at.getTime() - 24 * HOUR))
    return user
  }

  test('the email and the Today view say the same, from the whole profile (#375)', async () => {
    const now = new Date()
    const user = await subscriberNow(now, {
      skills: ['python', 'django'],
      desiredLevels: ['senior'],
      desiredWorkplaces: ['remote', 'hybrid'],
      location: 'Denver, CO',
      yearsOfExperience: 3,
      otherSkills: ['Figma'],
      workAuthorization: 'needs_sponsorship'
    })
    // Each is decided by one of the four: without it, all of them look worth applying to and
    // Figma is still to check
    const readings = {
      years: requirement('experience', '6+ years of Python experience', 'You have 6+ years of Python experience.', 6),
      location: requirement('location', 'Based in Texas', 'You must be based in Texas.'),
      visa: requirement('work_authorization', 'No visa sponsorship', 'We are unable to sponsor visas.'),
      other: requirement('required_skill', 'Figma', 'You know Figma well.')
    }
    for (const [id, reading] of Object.entries(readings)) {
      await addJob(id, { firstSeen: new Date(now.getTime() - HOUR), title: `Engineer ${id}` })
      await addReading(id, [reading], now)
    }

    await prepareDigests({ now })
    const { mailer, sent } = fakeMailer()
    assert.equal((await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })).sent, 1)
    const today = (await request(app).get('/me/today').set('Cookie', user.cookie)).body as DigestResponse

    assert.deepEqual(ids(today.worthApplying), ['other'])
    assert.deepEqual(today.worthApplying[0].toCheck, [])
    assert.deepEqual(ids(today.ruledOut).sort(), ['location', 'visa', 'years'])
    // The email quotes the posting, and never says what the profile does (#358)
    assert.match(sent[0].text, /We are unable to sponsor visas/)
    assert.doesNotMatch(sent[0].text + sent[0].html, /needs?[ _](?:visa )?sponsorship/i)
    // The Today view's answer, written as an email, is the email that was sent
    const { rows } = await db.execute({ sql: 'SELECT unsubscribe_token FROM digest_subscriptions WHERE user_id = ?', args: [user.id] })
    const { unsubscribeUrl } = digestUrls(SITE, String(rows[0].unsubscribe_token))
    assert.equal(sent[0].text, renderDigestEmail({ name: 'Ana <Smith>', digest: today, siteUrl: SITE, unsubscribeUrl }).text)
  })

  test('suggests saving the jobs worth applying to, and saves nothing itself', async () => {
    const now = new Date()
    const yesterday = new Date(now.getTime() - 24 * HOUR)
    const user = await subscriberNow(now)
    const other = await subscriberNow(now)
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR), title: 'Python\n<Engineer>' })
    await addJob('tracked', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('office', { firstSeen: new Date(now.getTime() - HOUR) })
    await addReading('good', [], now)
    await addReading('tracked', [], now)
    await addReading('office', [OFFICE], now)
    // Already in the user's applications: nothing to suggest
    const tracked = await request(app).post('/me/applications').set('Cookie', user.cookie).send({ jobId: 'tracked', status: 'applied' })
    assert.equal(tracked.status, 201)

    await prepareDigests({ now })
    const { mailer, sent } = fakeMailer()
    assert.equal((await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })).sent, 2)

    const saves = await pendingSaves(user.id)
    assert.equal(saves.length, 1)
    assert.equal(saves[0].sessionKey, 'digest')
    // The exact body the agent's confirm sends to POST /me/applications
    assert.deepEqual(saves[0].application, { job_id: 'good', status: 'saved', notes: '' })
    assert.equal(saves[0].summary, 'Save "Python <Engineer>" at Acme as saved')
    assert.equal((await pendingSaves(other.id)).length, 2)
    // The user's applications are unchanged until they confirm
    const applications = await request(app).get('/me/applications').set('Cookie', user.cookie)
    assert.deepEqual(applications.body.data.map((a: { jobId: string }) => a.jobId), ['tracked'])

    const email = sent.find(({ to }) => to === user.email)!
    assert.match(email.html, /Saves to confirm/)
    assert.match(email.html, /Save &quot;Python &lt;Engineer&gt;&quot; at Acme as saved/)
    assert.ok(email.html.includes(`${SITE}/today#saves`))
    assert.ok(email.text.includes('- Save "Python <Engineer>" at Acme as saved'))
    // No link in the email confirms anything: the id stays out of it
    assert.ok(!email.html.includes(saves[0].id))
    assert.ok(!email.text.includes(saves[0].id))

    // In the Today view, until confirmed or turned down
    const today = (await request(app).get('/me/today').set('Cookie', user.cookie)).body as DigestResponse
    assert.deepEqual(today.toConfirm.map(({ id, jobId, title, company, summary }) => ({ id, jobId, title, company, summary })), [
      { id: saves[0].id, jobId: 'good', title: 'Python\n<Engineer>', company: 'Acme', summary: saves[0].summary }
    ])
    assert.equal(today.toConfirm[0].expiresAt, iso(new Date(now.getTime() + 7 * 24 * HOUR)))

    // Tomorrow's digest lists the job again: still one suggestion
    const tomorrow = new Date(now.getTime() + 24 * HOUR)
    await addJob('another', { firstSeen: new Date(tomorrow.getTime() - HOUR) })
    await addReading('another', [], tomorrow)
    await setLastSent(user.id, yesterday)
    await prepareDigests({ now: tomorrow })
    await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now: tomorrow })
    assert.deepEqual((await pendingSaves(user.id)).map(({ application }) => (application as { job_id: string }).job_id).sort(), ['another', 'good'])
  })

  test('a suggested save can be turned down, by its user only', async () => {
    const user = await subscriber()
    const other = await signUp()
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR) })
    await addReading('good', [], now)
    await prepareDigests({ now })
    const { mailer } = fakeMailer()
    await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })
    const [save] = await pendingSaves(user.id)

    assert.equal((await request(app).delete(`/me/digest/saves/${save.id}`)).status, 401)
    assert.equal((await request(app).delete(`/me/digest/saves/${save.id}`).set('Cookie', other.cookie)).status, 404)
    assert.equal((await request(app).delete(`/me/digest/saves/${save.id}`).set('Cookie', user.cookie)).status, 204)
    assert.equal((await request(app).delete(`/me/digest/saves/${save.id}`).set('Cookie', user.cookie)).status, 404)
    assert.deepEqual(await pendingSaves(user.id), [])
  })

  test('a job saved some other way leaves the list; an expired suggestion does too', async () => {
    const now = new Date()
    const user = await subscriberNow(now)
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('later', { firstSeen: new Date(now.getTime() - HOUR) })
    await addReading('good', [], now)
    await addReading('later', [], now)
    await prepareDigests({ now })
    const { mailer } = fakeMailer()
    await sendDigests({ mailer, siteUrl: SITE, budget: unlimited(), now })
    const toConfirm = async () => ((await request(app).get('/me/today').set('Cookie', user.cookie)).body as DigestResponse).toConfirm
    assert.equal((await toConfirm()).length, 2)

    await request(app).post('/me/applications').set('Cookie', user.cookie).send({ jobId: 'good', status: 'saved' })
    assert.deepEqual((await toConfirm()).map(({ jobId }) => jobId), ['later'])

    await db.execute({ sql: 'UPDATE agent_pending_actions SET expires_at = ? WHERE user_id = ?', args: [Date.now() / 1000 - 1, user.id] })
    assert.deepEqual(await toConfirm(), [])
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

  test('deleting the account deletes its digests, subscription and suggested saves', async () => {
    const user = await subscriber()
    await addJob('unread', { firstSeen: new Date(now.getTime() - HOUR) })
    await addJob('good', { firstSeen: new Date(now.getTime() - HOUR) })
    await addReading('good', [], now)
    await prepareDigests({ now })
    await sendDigests({ mailer: fakeMailer().mailer, siteUrl: SITE, budget: unlimited(), now })
    assert.equal((await pendingSaves(user.id)).length, 1)
    const res = await request(app).delete('/me').set('Cookie', user.cookie).send({ password: 'correct horse battery' })
    assert.equal(res.status, 204)
    assert.deepEqual(await digestsOf(user.id), [])
    assert.deepEqual(await pendingSaves(user.id), [])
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
      digest: { worthApplying: [job], ruledOut: [], notChecked: [], total: 1, toConfirm: [] },
      siteUrl: SITE,
      unsubscribeUrl: `${SITE}/unsubscribe?digest=t`
    })
    assert.doesNotMatch(email.html, /<script>/)
    assert.match(email.html, /&lt;script&gt;/)
  })
})
