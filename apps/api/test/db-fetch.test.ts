import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { withErrorDetail } from '../src/db/fetch.js'

describe('database fetch', () => {
  test('logs the path, status and body of a refused request, never the host or token', async () => {
    const logged: string[] = []
    const fetch = withErrorDetail(
      async () => new Response('{"error":"Invalid request"}', { status: 400, headers: { 'content-type': 'application/json' } }),
      (message) => { logged.push(message) }
    )

    const request = new Request('https://db-user.turso.io/v3/pipeline', {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token' }
    })
    const res = await fetch(request)

    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { error: 'Invalid request' }, 'the client still reads the body')
    assert.deepEqual(logged, ['Database request /v3/pipeline failed with HTTP 400: {"error":"Invalid request"}'])
  })

  test('logs nothing for a successful request', async () => {
    const logged: string[] = []
    const fetch = withErrorDetail(async () => new Response('{}'), (message) => { logged.push(message) })

    const res = await fetch('https://db-user.turso.io/v3')

    assert.equal(res.status, 200)
    assert.deepEqual(logged, [])
  })
})
