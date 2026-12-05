import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import request from 'supertest'
import { assertProductionConfig } from '../src/config.js'
import { runMigrations } from '../src/db/migrations.js'
import { seedJobs } from '../src/db/seed.js'
import handler, { stripApiPrefix } from '../src/vercel.js'

await runMigrations()
await seedJobs()

describe('Vercel function', () => {
  test('answers the API under /api, as the rewrite sends it', async () => {
    const res = await request(handler).get('/api/health')

    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { status: 'ok' })
  })

  test('keeps the query string', async () => {
    const res = await request(handler).get('/api/jobs?limit=1')

    assert.equal(res.status, 200)
    assert.equal(res.body.data.length, 1)
  })

  test('unknown API routes answer a JSON 404, not the web app', async () => {
    const res = await request(handler).get('/api/nope')

    assert.equal(res.status, 404)
    assert.match(res.body.error, /GET \/nope/)
  })

  test('strips only a whole /api segment', () => {
    assert.equal(stripApiPrefix('/api/jobs?page=2'), '/jobs?page=2')
    assert.equal(stripApiPrefix('/api'), '/')
    assert.equal(stripApiPrefix('/api?x=1'), '/?x=1')
    assert.equal(stripApiPrefix('/apis/jobs'), '/apis/jobs')
    assert.equal(stripApiPrefix('/jobs'), '/jobs')
  })
})

describe('production settings', () => {
  const secret = 'x'.repeat(32)

  test('production refuses to run without JWT_SECRET', () => {
    assert.throws(() => assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: undefined }), /JWT_SECRET is not set/)
    assert.throws(() => assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: '' }), /JWT_SECRET is not set/)
  })

  test('production refuses a short JWT_SECRET', () => {
    assert.throws(() => assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: 'short' }), /too short/)
  })

  test('production runs with a long enough JWT_SECRET', () => {
    assert.doesNotThrow(() => assertProductionConfig({ NODE_ENV: 'production', JWT_SECRET: secret }))
  })

  test('development needs no JWT_SECRET', () => {
    assert.doesNotThrow(() => assertProductionConfig({ NODE_ENV: 'development', JWT_SECRET: undefined }))
  })
})
