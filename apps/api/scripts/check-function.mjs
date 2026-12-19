// Loads the built Vercel Function the way Vercel's Node.js runtime does, with `require(esm)` turned
// off, and sends it a request. Run after `pnpm build` (CI does): `pnpm check:function`.
// It fails if any CommonJS module the function loads `require()`s an ES module (ERR_REQUIRE_ESM),
// which tests can't catch: Node 22.12+ and 24 allow that by default, Vercel's runtime does not.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

assert.equal(process.features.require_module, false, 'run with --no-experimental-require-module, as Vercel does')

// An in-memory database: the check sends no query, and never touches a real one
process.env.DATABASE_URL = ':memory:'

const { default: handler } = await import('../../../api/index.js')

const server = createServer(handler)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
try {
  const { port } = server.address()
  const res = await fetch(`http://127.0.0.1:${port}/api/health`)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { status: 'ok' })
  console.log('The Vercel Function loads without require(esm) and answers /api/health')

  // The embedding model (#233) loads through the bundle when its files are there
  // (`pnpm models:fetch`); without them the route says it is unavailable
  const embeddings = await fetch(`http://127.0.0.1:${port}/api/health/embeddings`)
  const body = await embeddings.json()
  assert.ok(embeddings.status === 200 || (embeddings.status === 503 && body.status === 'unavailable'), JSON.stringify(body))
  console.log(`/api/health/embeddings: ${JSON.stringify(body)}`)
} finally {
  server.close()
}
