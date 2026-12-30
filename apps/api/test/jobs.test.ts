import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import request from 'supertest'
import { CONFIG } from '../src/config.js'
import { db } from '../src/db/database.js'
import { SEED_JOBS } from '../src/db/seed-data.js'
import type { Job, Paginated } from '../src/types.js'
import { createTestApp } from './helpers.js'

const app = await createTestApp()

async function getJobs (query: Record<string, string | number> = {}) {
  const res = await request(app).get('/jobs').query(query)
  return { res, body: res.body as Paginated<Job> }
}

describe('GET /jobs', () => {
  test('returns the first page with the default page size', async () => {
    const { res, body } = await getJobs()

    assert.equal(res.status, 200)
    assert.equal(body.total, SEED_JOBS.length)
    assert.equal(body.limit, CONFIG.DEFAULT_PAGE_SIZE)
    assert.equal(body.offset, 0)
    assert.equal(body.data.length, Math.min(CONFIG.DEFAULT_PAGE_SIZE, SEED_JOBS.length))
  })

  test('sorts jobs from newest to oldest', async () => {
    const { body } = await getJobs({ limit: CONFIG.MAX_PAGE_SIZE })
    const dates = body.data.map((job) => job.createdAt)

    assert.deepEqual(dates, dates.toSorted().reverse())
  })

  test('paginates with limit and offset without repeating jobs', async () => {
    const { body: first } = await getJobs({ limit: 5, offset: 0 })
    const { body: second } = await getJobs({ limit: 5, offset: 5 })

    assert.equal(first.data.length, 5)
    assert.equal(second.offset, 5)
    const firstIds = new Set(first.data.map((job) => job.id))
    assert.ok(second.data.every((job) => !firstIds.has(job.id)))
  })

  test('filters by text in the title, company or description', async () => {
    const { company } = SEED_JOBS[0]
    const { body } = await getJobs({ text: company.toUpperCase() })

    assert.ok(body.total >= 1)
    assert.ok(body.data.some((job) => job.company === company))
  })

  test('filters by technology, ignoring case', async () => {
    const expected = SEED_JOBS.filter((job) => job.technologies.includes('react')).length
    const { body } = await getJobs({ technology: 'React', limit: CONFIG.MAX_PAGE_SIZE })

    assert.equal(body.total, expected)
    assert.ok(body.data.every((job) => job.technologies.includes('react')))
  })

  test('filters by several technologies, matching jobs that use any of them', async () => {
    const wanted = ['react', 'python']
    const expected = SEED_JOBS.filter((job) => job.technologies.some((slug) => wanted.includes(slug))).length
    const { body } = await getJobs({ technology: ' React, python ,react,', limit: CONFIG.MAX_PAGE_SIZE })

    assert.ok(expected > SEED_JOBS.filter((job) => job.technologies.includes('react')).length)
    assert.equal(body.total, expected)
    assert.ok(body.data.every((job) => job.technologies.some((slug) => wanted.includes(slug))))
  })

  test('rejects more than 20 technologies', async () => {
    const { res } = await getJobs({ technology: Array.from({ length: 21 }, (_, index) => `tech${index}`).join(',') })

    assert.equal(res.status, 400)
  })

  test('filters by level', async () => {
    const expected = SEED_JOBS.filter((job) => job.level === 'junior').length
    const { body } = await getJobs({ level: 'junior', limit: CONFIG.MAX_PAGE_SIZE })

    assert.equal(body.total, expected)
    assert.ok(body.data.every((job) => job.level === 'junior'))
  })

  test('filters by workplace', async () => {
    const expected = SEED_JOBS.filter((job) => job.workplace === 'remote').length
    const { body } = await getJobs({ workplace: 'remote', limit: CONFIG.MAX_PAGE_SIZE })

    assert.equal(body.total, expected)
    assert.ok(body.data.every((job) => job.workplace === 'remote'))
  })

  test('combines filters', async () => {
    const expected = SEED_JOBS.filter((job) => job.level === 'senior' && job.workplace === 'remote').length
    const { body } = await getJobs({ level: 'senior', workplace: 'remote' })

    assert.equal(body.total, expected)
  })

  test('several values in one filter match any of them, and filters still combine', async () => {
    const levels = ['intern', 'junior']
    const workplaces = ['remote', 'hybrid']
    const expected = SEED_JOBS.filter((job) => levels.includes(job.level) && workplaces.includes(job.workplace)).length
    assert.ok(expected > 0)
    const { body } = await getJobs({ level: 'intern,junior', workplace: 'remote,hybrid', limit: CONFIG.MAX_PAGE_SIZE })

    assert.equal(body.total, expected)
    assert.ok(body.data.every((job) => levels.includes(job.level) && workplaces.includes(job.workplace)))
    // A job has one level, so the list is the sum of its values
    const junior = (await getJobs({ level: 'junior', workplace: 'remote,hybrid' })).body.total
    const intern = (await getJobs({ level: 'intern', workplace: 'remote,hybrid' })).body.total
    assert.equal(junior + intern, expected)
  })

  test('the intern level and the internship contract find the same jobs (#108)', async () => {
    const byLevel = (await getJobs({ level: 'intern', limit: CONFIG.MAX_PAGE_SIZE })).body
    const byContract = (await getJobs({ employmentType: 'internship', limit: CONFIG.MAX_PAGE_SIZE })).body

    assert.ok(byLevel.total > 0)
    assert.deepEqual(byLevel.data.map((job) => job.id).sort(), byContract.data.map((job) => job.id).sort())
  })

  test('list filters ignore duplicates, spaces and case', async () => {
    const { body: once } = await getJobs({ employmentType: 'contract,full-time' })
    const { body: twice } = await getJobs({ employmentType: ' Contract , full-time,contract,' })

    assert.equal(twice.total, once.total)
    assert.equal(once.total, SEED_JOBS.filter((job) => ['contract', 'full-time'].includes(job.employmentType)).length)
  })

  test('treats empty filters as not set', async () => {
    const { body } = await getJobs({ text: '', level: '', workplace: '', technology: '' })
    const { body: commas } = await getJobs({ technology: ' , ' })

    assert.equal(commas.total, SEED_JOBS.length)

    assert.equal(body.total, SEED_JOBS.length)
  })

  test('returns an empty page when nothing matches', async () => {
    const { res, body } = await getJobs({ text: 'no job has this text zzz' })

    assert.equal(res.status, 200)
    assert.equal(body.total, 0)
    assert.deepEqual(body.data, [])
  })

  const invalidQueries: Record<string, Record<string, string | number>> = {
    'an unknown level': { level: 'wizard' },
    'an unknown workplace': { workplace: 'moon' },
    'an unknown level inside a list': { level: 'junior,wizard' },
    'an unknown contract type inside a list': { employmentType: 'contract,gig' },
    'a list longer than the filter allows': { workplace: `remote,${'x'.repeat(200)}` },
    'a limit of 0': { limit: 0 },
    'a limit above the maximum': { limit: CONFIG.MAX_PAGE_SIZE + 1 },
    'a negative offset': { offset: -1 },
    'a non-numeric limit': { limit: 'ten' }
  }

  for (const [name, query] of Object.entries(invalidQueries)) {
    test(`responds 400 for ${name}`, async () => {
      const res = await request(app).get('/jobs').query(query)

      assert.equal(res.status, 400)
      assert.equal(res.body.error, 'Invalid query parameters')
      assert.ok(res.body.details)
    })
  }
})

describe('GET /jobs/:id', () => {
  test('returns the job', async () => {
    const { body } = await getJobs({ limit: 1 })
    const [job] = body.data

    const res = await request(app).get(`/jobs/${job.id}`)

    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ...job, descriptionHtml: null, alsoPostedOn: [], previewOnly: false })
  })

  test('serves the description HTML sanitized, even when the stored copy is not', async () => {
    const { body } = await getJobs({ limit: 1, offset: 1 })
    const [job] = body.data
    await db.execute({
      sql: 'UPDATE jobs SET description_html = ? WHERE id = ?',
      args: ['<h1>About us</h1><img src=x onerror=alert(1)><script>alert(1)</script><p><a href="javascript:alert(1)">Click</a> or <a href="https://example.com/team">meet the team</a></p>', job.id]
    })

    const res = await request(app).get(`/jobs/${job.id}`)

    assert.equal(res.status, 200)
    assert.equal(
      res.body.descriptionHtml,
      '<h3>About us</h3><p><a>Click</a> or <a href="https://example.com/team" target="_blank" rel="nofollow ugc noopener noreferrer">meet the team</a></p>'
    )
    const list = await getJobs({ limit: 1, offset: 1 })
    assert.equal('descriptionHtml' in list.body.data[0], false, 'only the job page needs the HTML')
  })

  test('responds 404 for an unknown id', async () => {
    const res = await request(app).get('/jobs/does-not-exist')

    assert.equal(res.status, 404)
    assert.equal(res.body.error, 'Job not found')
  })
})
