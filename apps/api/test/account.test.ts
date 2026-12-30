import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { FILES_NOT_DELETED, STORAGE_NOT_CONNECTED } from '../src/controllers/account.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { seedJobs } from '../src/db/seed.js'
import { EmailVerificationModel } from '../src/models/email-verification.js'
import { USER_TABLES } from '../src/models/user.js'
import type { ResumeStorage } from '../src/resume/storage.js'
import { signSession } from '../src/utils/session.js'
import { makePdf } from './resume-files.js'

await runMigrations()
await seedJobs()

const PASSWORD = 'correct horse battery'
const COOKIE = 'codehired_session'
const NO_LIMIT = { limit: 1000, windowMs: 60_000 }

// The private store, in memory. `failRemove` makes deleting files fail, as a Blob outage would.
function fakeStorage () {
  const files = new Map<string, Uint8Array>()
  const removed: string[][] = []
  const state = { failRemove: false }
  const storage: ResumeStorage = {
    async presignUpload () { return {} },
    async read (pathname) { return files.get(pathname) ?? null },
    async stream () { return null },
    async list (prefix) { return [...files.keys()].filter((pathname) => pathname.startsWith(prefix)) },
    async remove (pathnames) {
      if (state.failRemove) throw new Error('Blob store unavailable')
      removed.push(pathnames)
      for (const pathname of pathnames) files.delete(pathname)
    }
  }
  return { storage, files, removed, state }
}

const store = fakeStorage()
const app = createApp({ authRateLimit: NO_LIMIT, resume: { storage: store.storage, rateLimit: NO_LIMIT } })

let users = 0

async function signUp (target = app) {
  const res = await request(target).post('/auth/register')
    .send({ email: `delete${++users}@example.com`, password: PASSWORD, name: 'Ana Smith' })
  assert.equal(res.status, 201)
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
  const cookie = cookies.find((value) => value.startsWith(`${COOKIE}=`))!.split(';')[0]
  return { cookie, token: cookie.slice(COOKIE.length + 1), userId: Number(res.body.user.id) }
}

const deleteAccount = (cookie: string, password = PASSWORD, target = app) =>
  request(target).delete('/me').set('Cookie', cookie).send({ password })

// Every table with a `user_id` column, read from the database itself
async function tablesWithUserId () {
  const { rows } = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  const tables: string[] = []
  for (const { name } of rows) {
    const { rows: columns } = await db.execute(`SELECT name FROM pragma_table_info('${String(name)}')`)
    if (columns.some((column) => column.name === 'user_id')) tables.push(String(name))
  }
  return tables.sort()
}

const countRows = async (table: string, userId: number) =>
  Number((await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, args: [userId] })).rows[0].n)

// Fills every user-owned table for one user, through the API where there is a route
async function fillEverything ({ cookie, userId }: Awaited<ReturnType<typeof signUp>>) {
  const { rows: [job] } = await db.execute('SELECT id FROM jobs LIMIT 1')
  const as = (req: request.Test) => req.set('Cookie', cookie)

  assert.equal((await as(request(app).put(`/me/saved-jobs/${String(job.id)}`))).status, 204)
  assert.equal((await as(request(app).post('/me/applications')).send({ company: 'Acme', title: 'Frontend developer' })).status, 201)
  assert.equal((await as(request(app).put('/me/profile')).send({ headline: 'Frontend developer', skills: ['react'] })).status, 200)
  assert.equal((await as(request(app).post('/me/saved-searches')).send({ filters: { text: 'react' } })).status, 201)
  assert.equal((await as(request(app).put('/me/resume/facts/kubernetes')).send({ question: 'Have you used Kubernetes?', answer: 'Yes, at Acme' })).status, 200)
  // The full posting pasted for a preview-only job (#359)
  await db.execute({
    sql: "INSERT INTO pasted_postings (user_id, job_id, text, reading) VALUES (?, ?, 'The whole posting', '{}')",
    args: [userId, job.id]
  })
  // The daily digest (#134): the subscription, and a digest the job made
  assert.equal((await as(request(app).put('/me/digest')).send({ frequency: 'daily' })).status, 200)
  await db.execute({
    sql: "INSERT INTO digests (user_id, day, since, until, job_ids, status) VALUES (?, '2026-12-11', 'a', 'b', '[]', 'sent')",
    args: [userId]
  })

  const pathname = `resumes/${userId}/${randomUUID()}.pdf`
  store.files.set(pathname, makePdf(['Ana Smith', 'React developer']))
  const uploaded = await as(request(app).post('/me/resume')).send({ pathname, fileName: 'cv.pdf' })
  assert.equal(uploaded.status, 201)
  // The structured resume the user reviewed (#135)
  const resume = { name: 'Ana Smith', headline: '', summary: [], experience: [], education: [], skills: ['React'], sections: [] }
  assert.equal((await as(request(app).put('/me/resume/structured')).send({ uploadedAt: uploaded.body.uploadedAt, resume })).status, 200)
  // An upload that was never confirmed is in the store too
  store.files.set(`resumes/${userId}/${randomUUID()}.pdf`, makePdf(['draft']))

  // The agent's rows: its chat count and a save waiting for confirmation (apps/agent writes them),
  // made on another device: it goes with the account, not with the session that deletes it (#156)
  await db.execute({ sql: 'INSERT INTO agent_user_chats (day, user_id, chats) VALUES (?, ?, 1)', args: ['2026-12-11', userId] })
  await db.execute({
    sql: 'INSERT INTO agent_pending_actions (id, session_key, user_id, application, summary, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    args: [randomUUID(), createHash('sha256').update(randomUUID()).digest('hex'), userId, '{}', 'Save Acme', Date.now() / 1000 + 600]
  })

  // A verification link waiting to be opened (#182)
  await EmailVerificationModel.issue(userId)

  for (const table of USER_TABLES) assert.ok(await countRows(table, userId) > 0, `${table} has rows for user ${userId}`)
}

const filesOf = (userId: number) => [...store.files.keys()].filter((pathname) => pathname.startsWith(`resumes/${userId}/`))

describe('DELETE /me', () => {
  test('USER_TABLES lists every table with a user_id column', async () => {
    assert.deepEqual([...USER_TABLES].sort(), await tablesWithUserId())
  })

  test('answers 401 without a session', async () => {
    assert.equal((await request(app).delete('/me').send({ password: PASSWORD })).status, 401)
  })

  test('deletes the files, every row of the user and the session, and leaves other users alone', async () => {
    const ana = await signUp()
    const ben = await signUp()
    await fillEverything(ana)
    await fillEverything(ben)

    const res = await deleteAccount(ana.cookie)

    assert.equal(res.status, 204)
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
    assert.ok(cookies.some((cookie) => cookie.startsWith(`${COOKIE}=;`)), 'clears the session cookie')

    assert.deepEqual(filesOf(ana.userId), [])
    for (const table of await tablesWithUserId()) assert.equal(await countRows(table, ana.userId), 0, `${table} is empty for the deleted user`)
    const { rows } = await db.execute({ sql: 'SELECT id FROM users WHERE id = ?', args: [ana.userId] })
    assert.equal(rows.length, 0)

    // The old session no longer works
    assert.deepEqual((await request(app).get('/auth/me').set('Cookie', ana.cookie)).body, { user: null })
    assert.equal((await request(app).get('/me/profile').set('Cookie', ana.cookie)).status, 401)

    // Ben keeps everything
    assert.equal(filesOf(ben.userId).length, 2)
    for (const table of USER_TABLES) assert.ok(await countRows(table, ben.userId) > 0, `${table} still has Ben's rows`)
    assert.equal((await request(app).get('/auth/me').set('Cookie', ben.cookie)).body.user.id, ben.userId)
  })

  test('a deleted account\'s session never opens the account that gets its id next', async () => {
    // An account made a while ago, signed in on two devices
    const { userId } = await signUp()
    const createdAt = '2026-01-05T09:30:00Z'
    await db.execute({ sql: 'UPDATE users SET created_at = ? WHERE id = ?', args: [createdAt, userId] })
    const phone = `${COOKIE}=${await signSession({ id: userId, createdAt })}`
    const laptop = `${COOKIE}=${await signSession({ id: userId, createdAt })}`
    assert.equal((await deleteAccount(laptop)).status, 204)

    // SQLite gives the next account the highest id + 1: the deleted account's own id
    const next = await signUp()
    assert.equal(next.userId, userId)

    assert.deepEqual((await request(app).get('/auth/me').set('Cookie', phone)).body, { user: null })
    assert.equal((await request(app).get('/auth/me').set('Cookie', next.cookie)).body.user.id, next.userId)
  })

  test('a wrong or missing password deletes nothing, and keeps the session', async () => {
    const ana = await signUp()
    await fillEverything(ana)

    const wrong = await deleteAccount(ana.cookie, 'not my password')
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.error, 'Wrong password')
    assert.equal((await request(app).delete('/me').set('Cookie', ana.cookie).send({})).status, 400)

    assert.equal(filesOf(ana.userId).length, 2)
    for (const table of USER_TABLES) assert.ok(await countRows(table, ana.userId) > 0)
    assert.equal((await request(app).get('/auth/me').set('Cookie', ana.cookie)).body.user.id, ana.userId)
  })

  test('a failed Blob delete stops the deletion with a clear error', async () => {
    const ana = await signUp()
    await fillEverything(ana)
    store.state.failRemove = true
    try {
      const res = await deleteAccount(ana.cookie)
      assert.equal(res.status, 502)
      assert.equal(res.body.error, FILES_NOT_DELETED)
    } finally {
      store.state.failRemove = false
    }

    for (const table of USER_TABLES) assert.ok(await countRows(table, ana.userId) > 0, `${table} still has rows`)
    assert.equal(filesOf(ana.userId).length, 2)
    assert.equal((await request(app).get('/auth/me').set('Cookie', ana.cookie)).body.user.id, ana.userId)

    // Trying again once the store is back deletes it all
    assert.equal((await deleteAccount(ana.cookie)).status, 204)
    assert.deepEqual(filesOf(ana.userId), [])
  })

  test('without a file store: refuses while a resume row points to a file, deletes otherwise', async () => {
    const noStorage = createApp({ authRateLimit: NO_LIMIT, resume: { storage: null } })
    const ana = await signUp(noStorage)
    await fillEverything(ana)

    const res = await deleteAccount(ana.cookie, PASSWORD, noStorage)
    assert.equal(res.status, 503)
    assert.equal(res.body.error, STORAGE_NOT_CONNECTED)
    assert.ok(await countRows('profiles', ana.userId) > 0)

    const ben = await signUp(noStorage)
    assert.equal((await deleteAccount(ben.cookie, PASSWORD, noStorage)).status, 204)
  })

  test('counts failed attempts toward a rate limit', async () => {
    const limited = createApp({ authRateLimit: { limit: 2, windowMs: 60_000 }, resume: { storage: store.storage } })
    const ana = await signUp()
    assert.equal((await deleteAccount(ana.cookie, 'guess 1', limited)).status, 403)
    assert.equal((await deleteAccount(ana.cookie, 'guess 2', limited)).status, 403)
    assert.equal((await deleteAccount(ana.cookie, PASSWORD, limited)).status, 429)
  })
})
