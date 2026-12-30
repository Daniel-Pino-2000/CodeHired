import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { MAX_PASTED_POSTINGS, MAX_POSTING_CHARS } from '../src/controllers/pasted-posting.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { UserModel } from '../src/models/user.js'

await runMigrations()
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 } })

const PREVIEW = 'We are looking for an engineer to join our growing team in Denver…'
// A word that is nowhere else, to look for in every other answer and table
const SECRET = 'Zorblaxian'
const POSTING = `About the role\n\nYou will run our ${SECRET} platform.\n\n${'- Three years of Kotlin and Kafka in production\n'.repeat(4)}`.trim()

let made = 0
async function addJob (source: string, description = PREVIEW) {
  const id = `job-${++made}`
  await db.execute({
    sql: `INSERT INTO jobs (id, source, source_id, source_url, title, company, location, workplace, remote, level,
                            employment_type, currency, technologies, description_text, last_seen_at, created_at, first_seen_at)
          VALUES (?, ?, ?, 'https://jobs.example.com/1', 'Platform Engineer', 'Acme', 'Denver, CO', 'onsite', 0, 'mid',
                  'full-time', 'USD', '[]', ?, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')`,
    args: [id, source, id, description]
  })
  return id
}

async function signUp () {
  const email = `paster${++made}@example.com`
  const res = await request(app).post('/auth/register').send({ email, password: 'correct horse battery', name: 'Ana Smith' })
  assert.equal(res.status, 201)
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
  return { cookie: cookies.find((cookie) => cookie.startsWith('codehired_session='))!.split(';')[0], userId: Number(res.body.user.id) }
}

const path = (jobId: string) => `/me/postings/${jobId}`
const paste = (cookie: string, jobId: string, text: unknown = POSTING) => request(app).put(path(jobId)).set('Cookie', cookie).send({ text })
const read = async (cookie: string, jobId: string) => (await request(app).get(path(jobId)).set('Cookie', cookie)).body.posting

describe('previewOnly (#359)', () => {
  test('is true for a short text from a source that shares previews, and for nothing else', async () => {
    const previewOnly = async (id: string) => (await request(app).get(`/jobs/${id}`)).body.previewOnly
    assert.equal(await previewOnly(await addJob('adzuna')), true)
    assert.equal(await previewOnly(await addJob('jooble')), true)
    // JSearch cuts some descriptions short but sends most of them whole
    assert.equal(await previewOnly(await addJob('jsearch', 'A whole posting. '.repeat(100))), false)
    assert.equal(await previewOnly(await addJob('greenhouse')), false)
  })
})

describe('/me/postings/:jobId (#359)', () => {
  test('answers 401 without a session', async () => {
    const id = await addJob('adzuna')
    assert.equal((await request(app).get(path(id))).status, 401)
    assert.equal((await request(app).put(path(id)).send({ text: POSTING })).status, 401)
    assert.equal((await request(app).delete(path(id))).status, 401)
  })

  test('keeps the text, replaces it and removes it', async () => {
    const { cookie } = await signUp()
    const id = await addJob('adzuna')
    assert.equal(await read(cookie, id), null)

    const saved = await paste(cookie, id)
    assert.equal(saved.status, 200)
    assert.equal(saved.body.posting.text, POSTING)
    assert.match(saved.headers['cache-control'], /no-store/)
    assert.equal((await read(cookie, id)).text, POSTING)

    // What the agent read in the old text goes with it
    await db.execute({ sql: "UPDATE pasted_postings SET reading = '{}' WHERE job_id = ?", args: [id] })
    assert.equal((await paste(cookie, id, `${POSTING}\nNew line`)).status, 200)
    const { rows } = await db.execute({ sql: 'SELECT reading FROM pasted_postings WHERE job_id = ?', args: [id] })
    assert.deepEqual(rows.map((row) => row.reading), [null])

    assert.equal((await request(app).delete(path(id)).set('Cookie', cookie)).status, 204)
    assert.equal(await read(cookie, id), null)
    assert.equal((await request(app).delete(path(id)).set('Cookie', cookie)).status, 204)
  })

  test('belongs to one user: nobody else reads or removes it, and no job, list or search shows it', async () => {
    const [ana, ben] = [await signUp(), await signUp()]
    const id = await addJob('adzuna')
    await paste(ana.cookie, id)

    assert.equal(await read(ben.cookie, id), null)
    await request(app).delete(path(id)).set('Cookie', ben.cookie)
    assert.equal((await read(ana.cookie, id)).text, POSTING)

    for (const url of [`/jobs/${id}`, '/jobs?limit=50', `/jobs?text=${SECRET}`, '/me/recommendations', '/me/saved-jobs', '/me/today']) {
      for (const cookie of [ana.cookie, ben.cookie]) {
        const res = await request(app).get(url).set('Cookie', cookie)
        assert.equal(res.status, 200, url)
        assert.ok(!res.text.includes(SECRET), url)
      }
    }
    assert.equal((await request(app).get(`/jobs?text=${SECRET}`)).body.total, 0)

    // One table holds it, and no other
    const { rows: tables } = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'jobs_fts%'")
    for (const { name } of tables) {
      const { rows } = await db.execute(`SELECT * FROM "${String(name)}"`)
      assert.equal(JSON.stringify(rows).includes(SECRET), name === 'pasted_postings', String(name))
    }
  })

  test('is deleted with the account and with the job', async () => {
    const [ana, ben] = [await signUp(), await signUp()]
    const id = await addJob('adzuna')
    await paste(ana.cookie, id)
    await paste(ben.cookie, id)
    const left = async () => (await db.execute({ sql: 'SELECT user_id FROM pasted_postings WHERE job_id = ?', args: [id] })).rows.map((row) => Number(row.user_id))

    await UserModel.delete(ana.userId)
    assert.deepEqual(await left(), [ben.userId])
    await db.execute({ sql: 'DELETE FROM jobs WHERE id = ?', args: [id] })
    assert.deepEqual(await left(), [])
  })

  test('refuses a text that is too short or too long, and never logs it', async (t) => {
    const logged = t.mock.method(console, 'error', () => {})
    const { cookie } = await signUp()
    const id = await addJob('adzuna')
    for (const text of [null, 7, '', ` ${SECRET} ${' \n'.repeat(300)}`, 'x'.repeat(MAX_POSTING_CHARS + 1), 'x'.repeat(MAX_POSTING_CHARS * 3)]) {
      const res = await paste(cookie, id, text)
      assert.equal(res.status, 400)
      assert.ok(!res.text.includes(SECRET))
    }
    assert.equal((await paste(cookie, id, 'x'.repeat(MAX_POSTING_CHARS))).status, 200)
    assert.equal(logged.mock.callCount(), 0)
  })

  test('keeps plain text: line breaks stay, control characters go', async () => {
    const { cookie } = await signUp()
    const id = await addJob('adzuna')
    const res = await paste(cookie, id, `One\u0000\u001b[31m\r\nTwo\r\n\r\n\r\n\r\nThree 😀 ${'word '.repeat(30)}`)
    assert.match(res.body.posting.text, /^One\[31m\nTwo\n\nThree 😀 word/)
  })

  test('is only for jobs that have nothing but a preview', async () => {
    const { cookie } = await signUp()
    assert.equal((await paste(cookie, 'no-such-job')).status, 404)
    assert.equal((await paste(cookie, await addJob('greenhouse'))).status, 409)
  })

  test('has a limit per user, which a text already there never meets', async () => {
    const { cookie, userId } = await signUp()
    const id = await addJob('adzuna')
    await paste(cookie, id)
    const others = await Promise.all(Array.from({ length: MAX_PASTED_POSTINGS - 1 }, () => addJob('adzuna')))
    await db.batch(others.map((other) => ({ sql: "INSERT INTO pasted_postings (user_id, job_id, text) VALUES (?, ?, 'x')", args: [userId, other] })), 'write')

    assert.equal((await paste(cookie, id)).status, 200)
    assert.equal((await paste(cookie, await addJob('adzuna'))).status, 409)
  })

  // Runs last: it takes the table away
  test('before the migration has run, the job page and account deletion still work', async () => {
    const { cookie, userId } = await signUp()
    const id = await addJob('adzuna')
    await db.execute('DROP TABLE pasted_postings')

    assert.equal(await read(cookie, id), null)
    await UserModel.delete(userId)
    assert.equal(await UserModel.getById(userId), null)
  })
})
