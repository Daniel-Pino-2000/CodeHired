import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { JobModel } from '../src/models/job.js'
import type { NewJob } from '../src/models/job.js'
import type { JobFit, Level, RecommendationsResponse, Workplace } from '../src/types.js'
import { scoreFit } from '../src/utils/fit.js'
import type { FitCandidate, FitJob } from '../src/utils/fit.js'

interface FitVector {
  name: string
  candidate: FitCandidate
  job: FitJob
  expected: JobFit
}

// The cases the agent's Python rule is tested with too (apps/agent/tests/test_fit_vectors.py)
const VECTORS = JSON.parse(
  readFileSync(new URL('../../../packages/shared/fit-vectors.json', import.meta.url), 'utf8')
) as FitVector[]

describe('the fit score', () => {
  test('has shared cases to check', () => {
    assert.ok(VECTORS.length >= 10)
  })

  for (const { name, candidate, job, expected } of VECTORS) {
    test(`gives what the agent gives: ${name}`, () => {
      assert.deepEqual(scoreFit(job, candidate), expected)
    })
  }
})

await runMigrations()
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 } })

let users = 0

// A new account with this profile; its `codehired_session=<token>` cookie
async function signUpWith (profile: { skills?: string[], desiredLevels?: Level[], desiredWorkplaces?: Workplace[] }) {
  const res = await request(app).post('/auth/register')
    .send({ email: `fit${++users}@example.com`, password: 'correct horse battery', name: 'Ana Smith' })
  assert.equal(res.status, 201)
  const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
    .find((value) => value.startsWith('codehired_session='))!.split(';')[0]
  assert.equal((await request(app).put('/me/profile').set('Cookie', cookie).send(profile)).status, 200)
  return cookie
}

const recommendations = (cookie: string, query = '') =>
  request(app).get(`/me/recommendations${query}`).set('Cookie', cookie)

const DAY_MS = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z')

function job (id: string, fields: Partial<NewJob> & { createdAt?: string }) {
  return JobModel.insertStatement({
    id,
    title: 'Software Engineer',
    company: 'Acme',
    location: 'Austin, TX',
    workplace: 'remote',
    level: 'mid',
    employmentType: 'full-time',
    salaryMin: null,
    salaryMax: null,
    currency: 'USD',
    technologies: [],
    description: 'Build and run our web services.',
    createdAt: daysAgo(1),
    ...fields
  })
}

// Only these jobs: the ranking below depends on every listed job
await db.batch([
  'DELETE FROM jobs',
  job('perfect', { technologies: ['python', 'django'], level: 'junior', workplace: 'remote', salaryMin: 90000 }),
  job('half-skills', { technologies: ['python', 'go'], level: 'junior', workplace: 'remote' }),
  job('far-level', { technologies: ['python', 'django'], level: 'senior', workplace: 'remote' }),
  // Ties with `perfect` on score, but older
  job('perfect-older', { technologies: ['python', 'django'], level: 'junior', workplace: 'remote', createdAt: daysAgo(5) }),
  job('no-skill', { technologies: ['java'], level: 'junior', workplace: 'remote' }),
  job('no-technologies', { technologies: [], level: 'junior', workplace: 'remote' }),
  job('onsite', { technologies: ['python', 'django'], level: 'junior', workplace: 'onsite' }),
  "INSERT INTO jobs (id, source_id, title, company, location, workplace, level, technologies, description_text, closed_at) VALUES ('closed', 'closed', 'Python Engineer', 'Acme', 'Remote', 'remote', 'junior', '[\"python\"]', 'A closed job', '2026-01-01T00:00:00Z')"
], 'write')

describe('GET /me/recommendations', () => {
  test('answers 401 without a session', async () => {
    assert.equal((await request(app).get('/me/recommendations')).status, 401)
  })

  test('asks for skills while the profile has none', async () => {
    const res = await recommendations(await signUpWith({ desiredLevels: ['junior'] }))

    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { data: [], total: 0, limit: 10, offset: 0, needsSkills: true })
  })

  test('ranks the jobs sharing a skill by fit, best and then newest first', async () => {
    const cookie = await signUpWith({ skills: ['python', 'django'], desiredLevels: ['junior'], desiredWorkplaces: ['remote'] })

    const res = await recommendations(cookie)

    assert.equal(res.status, 200)
    const body = res.body as RecommendationsResponse
    assert.equal(body.needsSkills, false)
    // No skill in common, no technologies or closed: not recommended
    assert.deepEqual(body.data.map((item) => [item.id, item.fit.score]), [
      ['perfect', 100],
      ['perfect-older', 100],
      ['onsite', 90],
      ['half-skills', 65],
      ['far-level', 50]
    ])
    assert.equal(body.total, 5)
    const [best] = body.data
    assert.equal(best.title, 'Software Engineer')
    assert.equal(best.salaryMin, 90000)
    assert.deepEqual(best.fit, {
      score: 100,
      matchedSkills: ['python', 'django'],
      missingSkills: [],
      levelMatch: 'match',
      workplaceMatch: 'match',
      reason: '100/100: 2 of 2 technologies match.'
    })
    assert.deepEqual(body.data[3].fit.missingSkills, ['go'])
    assert.equal(body.data[4].fit.levelMatch, 'mismatch')
  })

  test('applies the usual filters and pages', async () => {
    const cookie = await signUpWith({ skills: ['python', 'django'], desiredLevels: ['junior'], desiredWorkplaces: ['remote'] })

    const onsite = (await recommendations(cookie, '?workplace=onsite')).body as RecommendationsResponse
    assert.deepEqual(onsite.data.map((item) => item.id), ['onsite'])

    const withSalary = (await recommendations(cookie, '?hasSalary=true')).body as RecommendationsResponse
    assert.deepEqual(withSalary.data.map((item) => item.id), ['perfect'])

    const second = (await recommendations(cookie, '?limit=2&offset=2')).body as RecommendationsResponse
    assert.deepEqual(second.data.map((item) => item.id), ['onsite', 'half-skills'])
    assert.equal(second.total, 5)
  })

  test('ranks on skills alone when any level and workplace will do', async () => {
    const cookie = await signUpWith({ skills: ['python'] })

    const body = (await recommendations(cookie)).body as RecommendationsResponse

    // Half of each job's technologies: the same score, so the newest come first
    assert.ok(body.data.every((item) => item.fit.score === 50))
    assert.equal(body.data.at(-1)!.id, 'perfect-older')
    assert.ok(body.data.every((item) => item.fit.levelMatch === 'unknown' && item.fit.workplaceMatch === 'unknown'))
  })

  test('answers 400 for a bad filter', async () => {
    const res = await recommendations(await signUpWith({ skills: ['python'] }), '?level=principal')

    assert.equal(res.status, 400)
    assert.ok(res.body.details.level)
  })
})
