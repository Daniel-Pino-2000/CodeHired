import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { parseUserIds } from '../src/config.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { percentile } from '../src/models/model-calls.js'
import type { ModelCallStats } from '../src/types.js'

await runMigrations()
const RATE = { limit: 1000, windowMs: 60_000 }
const open = createApp({ authRateLimit: RATE })

let users = 0

// A new account's session cookie and id
async function signUp () {
  const res = await request(open).post('/auth/register')
    .send({ email: `admin${++users}@example.com`, password: 'correct horse battery', name: 'Ana Smith' })
  assert.equal(res.status, 201)
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
  const cookie = cookies.find((value) => value.startsWith('codehired_session='))!.split(';')[0]
  return { cookie, id: Number(res.body.user.id) }
}

const NOW = Date.now() / 1000
const DAY = 86_400

// A model call row as the agent writes it (apps/agent/codehired_agent/monitoring.py)
async function call (row: { daysAgo?: number, hoursAgo?: number, feature: string, step?: string, outcome?: string, latency?: number, tokens?: number, removed?: [number, number] }) {
  await db.execute({
    sql: `INSERT INTO agent_model_calls (at, feature, step, prompt_version, model, input_tokens,
            output_tokens, latency_ms, outcome, retries, claims_removed, verifier_removed)
          VALUES (?, ?, ?, '5', 'openai/gpt-oss-120b', ?, 10, ?, ?, 0, ?, ?)`,
    args: [
      NOW - (row.daysAgo ?? 0) * DAY - (row.hoursAgo ?? 0) * 3600, row.feature, row.step ?? 'x', row.tokens ?? 100, row.latency ?? 1000,
      row.outcome ?? 'ok', row.removed?.[0] ?? null, row.removed?.[1] ?? null
    ]
  })
}

// A feedback row as the agent writes it (apps/agent/codehired_agent/feedback.py)
async function feedback (row: { daysAgo?: number, feature?: string, version?: string, part: string, outcome: string, distance?: number, reason?: string }) {
  await db.execute({
    sql: `INSERT INTO agent_feedback (at, feature, result_key, prompt_version, model, part, outcome, edit_distance, reason)
          VALUES (?, ?, 'k7f3q9x2m4p8w1z6', ?, 'openai/gpt-oss-120b', ?, ?, ?, ?)`,
    args: [
      NOW - (row.daysAgo ?? 0) * DAY, row.feature ?? 'tailor', row.version ?? '5', row.part, row.outcome,
      row.distance ?? null, row.reason ?? null
    ]
  })
}

describe('GET /admin/ai', () => {
  test('is a 404 for anyone outside the allowlist, signed in or not', async () => {
    const admin = await signUp()
    const visitor = await signUp()
    const app = createApp({ authRateLimit: RATE, admin: { adminIds: new Set([admin.id]) } })

    for (const res of [
      await request(app).get('/admin/ai'),
      await request(app).get('/admin/ai').set('Cookie', visitor.cookie),
      // No allowlist means no admins at all
      await request(open).get('/admin/ai').set('Cookie', admin.cookie)
    ]) {
      assert.equal(res.status, 404)
      assert.deepEqual(res.body, { error: 'Route GET /ai not found' })
    }
    assert.equal((await request(app).get('/admin/ai').set('Cookie', admin.cookie)).status, 200)
  })

  test('sums the calls per day and feature, with shares, latencies, tokens and removals', async () => {
    await db.execute('DELETE FROM agent_model_calls')
    const admin = await signUp()
    const app = createApp({ authRateLimit: RATE, admin: { adminIds: new Set([admin.id]), modelRequestsPerDay: 100, siteTokensPerDay: 160_000 } })
    for (const latency of [100, 200, 300, 400, 5000]) await call({ feature: 'chat', latency })
    await call({ feature: 'chat', outcome: 'rate-limited', tokens: 0 })
    await call({ feature: 'chat', outcome: 'error', tokens: 0 })
    await call({ feature: 'chat', outcome: 'paused', tokens: 0 })
    await call({ feature: 'tailor', step: 'tailoring' })
    await call({ feature: 'tailor', step: 'verification', removed: [1, 2] })
    await call({ feature: 'tailor', daysAgo: 1, step: 'verification', removed: [0, 1] })
    // Outside the 30 days asked for
    await call({ feature: 'chat', daysAgo: 40 })

    const res = await request(app).get('/admin/ai?days=30').set('Cookie', admin.cookie)

    assert.equal(res.status, 200)
    const stats = res.body as ModelCallStats
    assert.equal(stats.days, 30)
    assert.equal(stats.totalCalls, 11)
    assert.equal(stats.modelRequestsPerDay, 100)
    assert.equal(stats.siteTokensPerDay, 160_000)
    const chat = stats.features.find((f) => f.feature === 'chat')!
    assert.deepEqual(chat, { feature: 'chat', calls: 8, errorShare: 1 / 8, rateLimitShare: 1 / 8, p50Ms: 300, p95Ms: 5000 })
    const today = stats.perDay.find((d) => d.feature === 'chat')!
    assert.deepEqual(today.outcomes, { ok: 5, 'rate-limited': 1, 'daily-limit': 0, error: 1, paused: 1 })
    // Paused requests made no call and a 429 was refused: neither is a request the provider counts
    assert.deepEqual(stats.tokensPerDay.map((d) => d.calls), [1, 8])
    assert.equal(stats.tokensPerDay[1].tokens, 7 * 100 + 8 * 10)
    assert.deepEqual(stats.removals.map(({ feature, promptVersion, documents, claimsRemoved, verifierRemoved }) =>
      [feature, promptVersion, documents, claimsRemoved, verifierRemoved]), [['tailor', '5', 1, 0, 1], ['tailor', '5', 1, 1, 2]])
  })

  test('counts the requests of the last 24 hours, the window Groq counts in (#261)', async () => {
    await db.execute('DELETE FROM agent_model_calls')
    const admin = await signUp()
    const app = createApp({ authRateLimit: RATE, admin: { adminIds: new Set([admin.id]) } })
    await call({ feature: 'chat' })
    await call({ feature: 'chat', hoursAgo: 23 })
    await call({ feature: 'chat', hoursAgo: 1, outcome: 'error', tokens: 0 })
    // Not requests Groq counted, or outside the 24 hours
    await call({ feature: 'chat', hoursAgo: 1, outcome: 'daily-limit', tokens: 0 })
    await call({ feature: 'chat', hoursAgo: 1, outcome: 'paused', tokens: 0 })
    await call({ feature: 'chat', hoursAgo: 25 })

    const stats = (await request(app).get('/admin/ai?days=7').set('Cookie', admin.cookie)).body as ModelCallStats

    assert.deepEqual(stats.last24Hours, { calls: 3, tokens: 2 * 100 + 3 * 10 })
    // The defaults: Groq's free plan for gpt-oss-120b, and the agent's own budget
    assert.equal(stats.modelRequestsPerDay, 100)
    assert.equal(stats.siteTokensPerDay, 160_000)
  })

  test('leaves a streamed call the user stopped out of the latencies, but counts it (#235)', async () => {
    await db.execute('DELETE FROM agent_model_calls')
    const admin = await signUp()
    const app = createApp({ authRateLimit: RATE, admin: { adminIds: new Set([admin.id]) } })
    for (const latency of [1000, 2000, 3000]) await call({ feature: 'chat', step: 'tools', latency })
    await call({ feature: 'chat', step: 'stopped', latency: 50 })

    const res = await request(app).get('/admin/ai?days=30').set('Cookie', admin.cookie)

    const chat = (res.body as ModelCallStats).features.find((f) => f.feature === 'chat')!
    assert.deepEqual(chat, { feature: 'chat', calls: 4, errorShare: 0, rateLimitShare: 0, p50Ms: 2000, p95Ms: 3000 })
  })

  test('sums how users treat the suggestions, by prompt version, and the thumbs (#234)', async () => {
    await db.execute('DELETE FROM agent_feedback')
    const admin = await signUp()
    const app = createApp({ authRateLimit: RATE, admin: { adminIds: new Set([admin.id]) } })
    await feedback({ part: 'replace', outcome: 'kept' })
    await feedback({ part: 'replace', outcome: 'edited', distance: 12 })
    await feedback({ part: 'replace', outcome: 'edited', distance: 30 })
    await feedback({ part: 'replace', outcome: 'rejected' })
    await feedback({ part: 'replace', outcome: 'kept', version: '4' })
    await feedback({ part: 'letter', outcome: 'regenerated' })
    await feedback({ part: 'result', outcome: 'down', reason: 'invented' })
    await feedback({ part: 'result', outcome: 'down' })
    await feedback({ part: 'result', outcome: 'up' })
    await feedback({ part: 'result', outcome: 'up', feature: 'fit-check', version: '3' })
    // Outside the 30 days asked for
    await feedback({ part: 'add', outcome: 'rejected', daysAgo: 40 })

    const res = await request(app).get('/admin/ai?days=30').set('Cookie', admin.cookie)

    const { outcomes, ratings } = (res.body as ModelCallStats).feedback
    assert.deepEqual(outcomes.map(({ day: _, ...rest }) => rest), [
      { feature: 'tailor', promptVersion: '4', part: 'replace', kept: 1, edited: 0, rejected: 0, regenerated: 0, editDistance: 0 },
      { feature: 'tailor', promptVersion: '5', part: 'letter', kept: 0, edited: 0, rejected: 0, regenerated: 1, editDistance: 0 },
      { feature: 'tailor', promptVersion: '5', part: 'replace', kept: 1, edited: 2, rejected: 1, regenerated: 0, editDistance: 42 }
    ])
    assert.deepEqual(ratings.map(({ day: _, ...rest }) => rest), [
      { feature: 'fit-check', promptVersion: '3', up: 1, down: 0, reasons: { invented: 0, generic: 0, tone: 0 } },
      { feature: 'tailor', promptVersion: '5', up: 1, down: 2, reasons: { invented: 1, generic: 0, tone: 0 } }
    ])
  })

  test('holds only names and numbers: no text, no user', async () => {
    const admin = await signUp()
    const app = createApp({ authRateLimit: RATE, admin: { adminIds: new Set([admin.id]) } })
    const res = await request(app).get('/admin/ai').set('Cookie', admin.cookie)
    const { rows } = await db.execute("SELECT name, type FROM pragma_table_info('agent_model_calls')")
    const text = rows.filter((row) => String(row.type).toUpperCase() === 'TEXT').map((row) => String(row.name))
    assert.deepEqual(text.sort(), ['feature', 'model', 'outcome', 'prompt_version', 'step'])
    assert.ok(!rows.some((row) => /user|resume|prompt_text|response|content/.test(String(row.name))))
    assert.ok(!JSON.stringify(res.body).includes('example.com'))
    // The feedback rows (#234): names from fixed lists, the random result key and numbers
    const feedbackColumns = await db.execute("SELECT name, type FROM pragma_table_info('agent_feedback')")
    const feedbackText = feedbackColumns.rows.filter((row) => String(row.type).toUpperCase() === 'TEXT').map((row) => String(row.name))
    assert.deepEqual(feedbackText.sort(), ['feature', 'model', 'outcome', 'part', 'prompt_version', 'reason', 'result_key'])
    assert.ok(!feedbackColumns.rows.some((row) => /user|resume|text|content|comment/.test(String(row.name))))
    await assert.rejects(db.execute(`INSERT INTO agent_feedback (at, feature, result_key, prompt_version, model, part, outcome, reason)
      VALUES (0, 'tailor', 'k7f3q9x2m4p8w1z6', '5', 'm', 'result', 'down', 'It said I led a team of 12')`))
  })
})

describe('the admin helpers', () => {
  test('ADMIN_USER_IDS takes ids and leaves out anything else', () => {
    assert.deepEqual([...parseUserIds(' 1, 42;x  a@b.c 7 ')], [1, 42, 7])
    assert.equal(parseUserIds(undefined).size, 0)
  })

  test('percentiles are nearest-rank', () => {
    assert.equal(percentile([], 50), null)
    assert.equal(percentile([10], 95), 10)
    assert.equal(percentile([1, 2, 3, 4], 50), 2)
    assert.equal(percentile([1, 2, 3, 4], 95), 4)
  })
})
