import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { seedJobs } from '../src/db/seed.js'
import { createOnnxEmbedder, normalize, type Embedder } from '../src/embeddings/embedder.js'
import { fetchModelFiles, hasModelFiles, modelFilesPresent, sha256 } from '../src/embeddings/files.js'
import { EMBEDDING_MODEL, type EmbeddingModel as ModelSpec } from '../src/embeddings/models.js'
import { createShortWriter } from '../src/db/short-writes.js'
import { describeRemoval, OLD_INDEX, OLD_TABLE, removeOldVectors, type OldVectorsRemoval } from '../src/embeddings/remove-old-vectors.js'
import { syncJobVectors } from '../src/embeddings/sync.js'
import { jobText, jobTextHash, JOB_TEXT_VERSION } from '../src/embeddings/text.js'
import { EmbeddingModel } from '../src/models/embedding.js'
import { fuse, reciprocalRankFusion, RRF_K } from '../src/models/matching.js'
import { ResumeModel } from '../src/models/resume.js'
import type { Job, MatchesResponse, Paginated, SemanticSearchResponse } from '../src/types.js'

// A stand-in for the model: each word adds to one of 384 numbers (a hashed bag of words), so texts
// that share words are near each other. Deterministic and instant.
function fakeEmbedder (model = 'fake-bag-of-words@1'): Embedder & { calls: number } {
  const vectorOf = (text: string) => {
    const vector = new Float32Array(384)
    for (const word of text.toLowerCase().match(/[a-z0-9+#]+/g) ?? []) {
      let hash = 0
      for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
      vector[hash % 384] += 1
    }
    return normalize(vector)
  }
  const embedder = {
    model,
    dimensions: 384,
    calls: 0,
    async embed (texts: readonly string[]) {
      embedder.calls += texts.length
      return texts.map(vectorOf)
    },
    async embedLong (text: string) {
      embedder.calls++
      return vectorOf(text)
    }
  }
  return embedder
}

await runMigrations()
await seedJobs()
const embedder = fakeEmbedder()
const app = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 }, embedder: async () => embedder })
const appWithoutModel = createApp({ authRateLimit: { limit: 1000, windowMs: 60_000 }, embedder: async () => null })

const listedCount = async () => Number((await db.execute(`
  SELECT COUNT(*) AS n FROM jobs WHERE closed_at IS NULL AND duplicate_of IS NULL
`)).rows[0].n)

describe('job text', () => {
  test('is the title, the technologies and the start of the description', () => {
    const text = jobText({ title: 'Frontend Engineer ', technologies: ['react', 'typescript'], description: 'Build   the\n\nweb app.' })
    assert.equal(text, 'Frontend Engineer\nSkills: react, typescript.\nBuild the web app.')
  })

  test('cuts a long description at a word', () => {
    const text = jobText({ title: 'T', technologies: [], description: 'word '.repeat(1000) })
    assert.ok(text.length < 1300)
    assert.ok(text.endsWith('word…'))
  })

  test('hash changes with the content hash and the text version', () => {
    assert.equal(jobTextHash('abc', 'id-1'), `v${JOB_TEXT_VERSION}:abc`)
    assert.equal(jobTextHash(null, 'id-1'), `v${JOB_TEXT_VERSION}:id:id-1`)
  })
})

describe('reciprocal rank fusion', () => {
  test('adds 1 / (k + position) over the lists', () => {
    const scores = reciprocalRankFusion([['a', 'b'], ['b', 'c']])
    assert.equal(scores.get('a'), 1 / (RRF_K + 1))
    assert.equal(scores.get('b'), 1 / (RRF_K + 2) + 1 / (RRF_K + 1))
    assert.equal(scores.get('c'), 1 / (RRF_K + 2))
  })

  test('ranks a job both lists like above one only one list likes', () => {
    assert.deepEqual(fuse([['a', 'b', 'c'], ['b', 'c', 'a']]), ['b', 'a', 'c'])
    // Ties keep the first list's order
    assert.deepEqual(fuse([['x', 'y'], ['y', 'x']]), ['x', 'y'])
  })
})

describe('job vectors', () => {
  // The index and table of migration 027, as production had them: every job with a vector in both
  const restoreOldVectors = async () => {
    await db.execute(`CREATE TABLE IF NOT EXISTS ${OLD_TABLE} (job_id TEXT PRIMARY KEY, model TEXT, text_hash TEXT, embedding F32_BLOB(384))`)
    await db.execute(`CREATE INDEX IF NOT EXISTS ${OLD_INDEX} ON ${OLD_TABLE} (libsql_vector_idx(embedding, 'metric=cosine'))`)
    const { rows } = await db.execute('SELECT job_id FROM job_vectors ORDER BY id')
    for (const [index, row] of rows.entries()) {
      const [vector] = await embedder.embed([`job ${index}`], 'document')
      await db.execute({ sql: `INSERT INTO ${OLD_TABLE} VALUES (?, 'm', 'h', ?)`, args: [row.job_id, new Uint8Array(vector.buffer)] })
    }
    return rows.length
  }
  const oldNames = async () => (await db.execute({ sql: 'SELECT name FROM sqlite_master WHERE name LIKE ?', args: [`%${OLD_TABLE}%`] })).rows.length

  test('pnpm embed removes the old index and table, but only once every job has its vector (#354)', async () => {
    const quiet = { info: () => {} }
    assert.ok(await oldNames() > 0)
    assert.equal((await syncJobVectors(embedder, { limit: 1, logger: quiet })).oldVectors, null)
    assert.ok(await oldNames() > 0)
    assert.equal((await syncJobVectors(embedder, { logger: quiet })).oldVectors?.state, 'removed')
    assert.equal(await oldNames(), 0)
    assert.equal((await syncJobVectors(embedder, { logger: quiet })).oldVectors, null)
    await db.execute('DELETE FROM job_vectors')
  })

  test('the removal can stop anywhere and go on, and searches never notice (#354)', async () => {
    const quiet = { info: () => {} }
    await syncJobVectors(embedder, { logger: quiet })
    const count = await restoreOldVectors()
    const [query] = await embedder.embed(['react frontend'], 'query')
    const before = await EmbeddingModel.nearestJobs(embedder.model, query)
    // Every look at the clock is a second later, so each run has time for one round of 7 rows
    const run = () => {
      let clock = 0
      return removeOldVectors({ writer: createShortWriter({ startSize: 1, pauseMs: 0 }), maxMs: 1500, chunk: 7, logger: quiet, now: () => (clock += 1000) })
    }
    const first = await run()
    assert.deepEqual(first, { state: 'started', removed: 7, remaining: count - 7 + count })
    assert.match(describeRemoval(first!), /7 rows removed, .* left for the next run/)

    let last: OldVectorsRemoval | null = first
    for (let runs = 1; last?.state === 'started'; runs++) {
      assert.ok(runs < count, 'it gets to the end')
      assert.deepEqual(await EmbeddingModel.nearestJobs(embedder.model, query), before)
      last = await run()
    }
    assert.equal(last?.state, 'removed')
    assert.equal(await oldNames(), 0)
    assert.equal(await run(), null)
    assert.equal(await EmbeddingModel.countJobVectors(embedder.model), count)
    assert.deepEqual(await EmbeddingModel.nearestJobs(embedder.model, query), before)
  })

  test('a database that refuses keeps the old index, and the run goes on (#354)', async () => {
    await restoreOldVectors()
    const refusing = createShortWriter({ pauseMs: 0, write: async () => { throw new Error('table may not be modified') } })
    const result = await removeOldVectors({ writer: refusing, logger: { info: () => {} } })
    assert.equal(result?.state, 'failed')
    assert.match(describeRemoval(result!), /WARNING.*table may not be modified/)
    assert.equal((await removeOldVectors({ logger: { info: () => {} } }))?.state, 'removed')
    await db.execute('DELETE FROM job_vectors')
  })

  test('pnpm embed embeds every listed job once, then only new or changed ones', async () => {
    const first = await syncJobVectors(embedder, { logger: { info: () => {} } })
    assert.equal(first.embedded, await listedCount())
    assert.equal(first.remaining, 0)
    assert.equal(first.total, first.embedded)

    const second = await syncJobVectors(embedder, { logger: { info: () => {} } })
    assert.equal(second.embedded, 0)

    // A changed job is embedded again
    const { rows: [job] } = await db.execute('SELECT id FROM jobs ORDER BY id LIMIT 1')
    await db.execute({ sql: "UPDATE jobs SET content_hash = 'changed' WHERE id = ?", args: [job.id] })
    const third = await syncJobVectors(embedder, { logger: { info: () => {} } })
    assert.equal(third.embedded, 1)
  })

  test('a job that closes loses its vector', async () => {
    const { rows: [job] } = await db.execute('SELECT id FROM jobs ORDER BY id DESC LIMIT 1')
    await db.execute({ sql: "UPDATE jobs SET closed_at = '2026-01-01T00:00:00Z' WHERE id = ?", args: [job.id] })
    const summary = await syncJobVectors(embedder, { logger: { info: () => {} } })
    assert.equal(summary.deleted, 1)
    assert.equal((await db.execute({ sql: 'SELECT 1 FROM job_vectors WHERE job_id = ?', args: [job.id] })).rows.length, 0)
    await db.execute({ sql: 'UPDATE jobs SET closed_at = NULL WHERE id = ?', args: [job.id] })
    assert.equal((await syncJobVectors(embedder, { logger: { info: () => {} } })).embedded, 1)
  })

  test('a time budget stops between batches, keeps what was written and leaves the rest', async () => {
    const other = fakeEmbedder('fake-timed-model@1')
    // Every look at the clock is a minute later: the first batch starts, the second doesn't
    let clock = 0
    const summary = await syncJobVectors(other, { writeSize: 2, maxMs: 90_000, now: () => (clock += 60_000), logger: { info: () => {} } })
    assert.equal(summary.embedded, 2)
    assert.equal(summary.total, 2)
    assert.equal(summary.remaining, (await listedCount()) - 2)
    assert.equal((await syncJobVectors(embedder, { logger: { info: () => {} } })).embedded, await listedCount())
  })

  test('a limit leaves the rest for the next run', async () => {
    const other = fakeEmbedder('fake-other-model@1')
    const summary = await syncJobVectors(other, { limit: 3, logger: { info: () => {} } })
    // Another model's vectors are replaced, not mixed
    assert.equal(summary.embedded, 3)
    assert.equal(summary.remaining, (await listedCount()) - 3)
    assert.equal((await syncJobVectors(embedder, { logger: { info: () => {} } })).embedded, await listedCount())
  })

  test('the nearest-jobs query reads each vector once and only the nearest jobs (query plan)', async () => {
    const [vector] = await embedder.embed(['react frontend'], 'query')
    const { sql, args } = EmbeddingModel.nearestJobsQuery(embedder.model, vector, { workplace: ['remote'] }, 10, new Date())
    const { rows } = await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })
    const plan = rows.map((row) => String(row.detail)).join('\n')
    assert.match(plan, /SCAN job_vectors\b/)
    assert.match(plan, /SEARCH jobs USING INDEX \S+ \(id=\?\)/)
    assert.doesNotMatch(plan, /SCAN jobs\b/)
  })

  test('nearest jobs come most similar first, and pass the filters', async () => {
    const [vector] = await embedder.embed(['React TypeScript frontend developer'], 'query')
    const near = await EmbeddingModel.nearestJobs(embedder.model, vector)
    assert.ok(near.length > 0)
    for (let i = 1; i < near.length; i++) assert.ok(near[i - 1].similarity >= near[i].similarity)

    const remote = await EmbeddingModel.nearestJobs(embedder.model, vector, { workplace: ['remote'] })
    const { rows } = await db.execute(`SELECT id FROM jobs WHERE workplace = 'remote'`)
    const remoteIds = new Set(rows.map((row) => String(row.id)))
    assert.ok(remote.length > 0)
    assert.ok(remote.every(({ id }) => remoteIds.has(id)))
  })
})

describe('GET /jobs?mode=semantic', () => {
  test('ranks by similarity to the text, with each job\'s similarity', async () => {
    const res = await request(app).get('/jobs').query({ text: 'React frontend developer', mode: 'semantic', limit: 5 })
    assert.equal(res.status, 200)
    const body = res.body as SemanticSearchResponse
    assert.equal(body.mode, 'semantic')
    assert.equal(body.data.length, 5)
    assert.ok(body.total >= 5)
    assert.ok(body.data.every(({ similarity }) => typeof similarity === 'number'))
    assert.match(body.data[0].title, /front|react/i)
    assert.match(String(res.headers['server-timing']), /embed;dur=\d+/)
  })

  test('pages through the same ranking', async () => {
    const all = (await request(app).get('/jobs').query({ text: 'backend engineer', mode: 'semantic', limit: 10 })).body as SemanticSearchResponse
    const second = (await request(app).get('/jobs').query({ text: 'backend engineer', mode: 'semantic', limit: 5, offset: 5 })).body as SemanticSearchResponse
    assert.deepEqual(second.data.map(({ id }) => id), all.data.slice(5, 10).map(({ id }) => id))
  })

  test('fuses the nearest jobs with the keyword matches', async () => {
    const text = 'Kubernetes platform engineer'
    const semantic = (await request(app).get('/jobs').query({ text, mode: 'semantic', limit: 50 })).body as SemanticSearchResponse
    const keyword = (await request(app).get('/jobs').query({ text, sort: 'relevance', limit: 50 })).body as Paginated<Job>
    const [vector] = await embedder.embed([text], 'query')
    const near = await EmbeddingModel.nearestJobs(embedder.model, vector)
    assert.deepEqual(semantic.data.map(({ id }) => id), fuse([near.map(({ id }) => id), keyword.data.map(({ id }) => id)]).slice(0, 50))
    // Every keyword match is in, also those far from the text
    const ids = new Set(semantic.data.map(({ id }) => id))
    assert.ok(keyword.data.every(({ id }) => ids.has(id)))
  })

  test('keyword search is unchanged, and the default', async () => {
    const res = await request(app).get('/jobs').query({ text: 'react' })
    assert.equal(res.status, 200)
    assert.equal(res.body.mode, undefined)
    assert.ok(res.body.data.every((job: { similarity?: number }) => job.similarity === undefined))
  })

  test('refuses an unknown mode', async () => {
    const res = await request(app).get('/jobs').query({ text: 'react', mode: 'vibes' })
    assert.equal(res.status, 400)
    assert.ok(res.body.details.mode)
  })

  test('answers 503 when the model does not run here', async () => {
    const res = await request(appWithoutModel).get('/jobs').query({ text: 'react', mode: 'semantic' })
    assert.equal(res.status, 503)
  })
})

describe('GET /me/matches', () => {
  let users = 0
  async function signUp (target = app) {
    const res = await request(target).post('/auth/register')
      .send({ email: `match${++users}@example.com`, password: 'correct horse battery', name: 'Ana Smith' })
    assert.equal(res.status, 201)
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])
      .find((value) => value.startsWith('codehired_session='))!.split(';')[0]
    const me = await request(target).get('/auth/me').set('Cookie', cookie)
    return { cookie, id: Number(me.body.user?.id ?? me.body.id) }
  }
  const resume = (userId: number, text: string) => ResumeModel.replace(userId, {
    pathname: `resumes/${userId}/x.pdf`, fileName: 'resume.pdf', contentType: 'application/pdf', sizeBytes: 100, text, textTruncated: false
  })

  test('needs a session', async () => {
    assert.equal((await request(app).get('/me/matches')).status, 401)
  })

  test('asks for a resume when there is none', async () => {
    const { cookie } = await signUp()
    const res = await request(app).get('/me/matches').set('Cookie', cookie)
    assert.equal(res.status, 200)
    assert.equal((res.body as MatchesResponse).resume, 'missing')
    assert.deepEqual(res.body.data, [])
  })

  test('ranks jobs by the resume, alone by default or combined with the fit score', async () => {
    const { cookie, id } = await signUp()
    await request(app).put('/me/profile').set('Cookie', cookie).send({ skills: ['react', 'typescript'] })
    await resume(id, 'Frontend developer. React, TypeScript, CSS. Built web apps and design systems.')

    const before = embedder.calls
    const res = await request(app).get('/me/matches').set('Cookie', cookie).query({ limit: 5 })
    assert.equal(res.status, 200)
    const body = res.body as MatchesResponse
    assert.equal(body.resume, 'ready')
    assert.equal(body.ranking, 'embedding')
    assert.equal(body.data.length, 5)
    for (let i = 1; i < body.data.length; i++) assert.ok(body.data[i - 1].similarity >= body.data[i].similarity)
    assert.match(body.data[0].title, /front|react/i)
    assert.ok(body.data.every((job) => typeof job.similarity === 'number' && job.fit.score !== undefined))
    // The vector was made once and stored
    assert.equal(embedder.calls, before + 1)
    await request(app).get('/me/matches').set('Cookie', cookie)
    assert.equal(embedder.calls, before + 1)

    const combined = (await request(app).get('/me/matches').set('Cookie', cookie).query({ ranking: 'combined', limit: 50 })).body as MatchesResponse
    assert.equal(combined.ranking, 'combined')
    assert.match(combined.data[0].title, /front|react/i)
    // Fused, so not in order of similarity alone
    assert.ok(combined.data.some((job, i) => i > 0 && combined.data[i - 1].similarity < job.similarity))
  })

  test('a new resume text makes a new vector; removing the resume removes it', async () => {
    const { cookie, id } = await signUp()
    await resume(id, 'Backend engineer, Go and Kafka.')
    await request(app).get('/me/matches').set('Cookie', cookie)
    assert.ok(await EmbeddingModel.resumeVector(id, embedder.model, 'Backend engineer, Go and Kafka.'))
    await resume(id, 'Data engineer, Spark and Airflow.')
    assert.equal(await EmbeddingModel.resumeVector(id, embedder.model, 'Data engineer, Spark and Airflow.'), null)
    await request(app).get('/me/matches').set('Cookie', cookie)
    assert.ok(await EmbeddingModel.resumeVector(id, embedder.model, 'Data engineer, Spark and Airflow.'))

    await ResumeModel.remove(id)
    const { rows } = await db.execute({ sql: 'SELECT 1 FROM resume_embeddings WHERE user_id = ?', args: [id] })
    assert.equal(rows.length, 0)
  })

  test('says the model is unavailable when it does not run here', async () => {
    const { cookie, id } = await signUp(appWithoutModel)
    await resume(id, 'Frontend developer')
    const res = await request(appWithoutModel).get('/me/matches').set('Cookie', cookie)
    assert.equal(res.body.resume, 'unavailable')
  })

  test('refuses an unknown ranking', async () => {
    const { cookie } = await signUp()
    assert.equal((await request(app).get('/me/matches').set('Cookie', cookie).query({ ranking: 'random' })).status, 400)
  })
})

describe('GET /health/embeddings', () => {
  test('reports the model and how long it took', async () => {
    const res = await request(app).get('/health/embeddings')
    assert.equal(res.status, 200)
    assert.equal(res.body.model, embedder.model)
    assert.equal(typeof res.body.embedMs, 'number')
  })

  test('answers 503 without the model', async () => {
    assert.equal((await request(appWithoutModel).get('/health/embeddings')).status, 503)
  })
})

const root = await mkdtemp(path.join(tmpdir(), 'codehired-models-'))
after(() => rm(root, { recursive: true, force: true }))

describe('model files', () => {
  const bytes = new TextEncoder().encode('fake model')
  const spec = (hash: string): ModelSpec => ({
    ...EMBEDDING_MODEL,
    id: 'fake-model@0000000/q8',
    files: {
      'model.onnx': { path: 'onnx/model.onnx', sha256: hash },
      'tokenizer.json': { path: 'tokenizer.json', sha256: hash },
      'tokenizer_config.json': { path: 'tokenizer_config.json', sha256: hash }
    }
  })
  const fakeFetch = (async () => new Response(bytes)) as typeof fetch

  test('are downloaded from the pinned revision and checked', async () => {
    const urls: string[] = []
    const fetchFn = (async (url: string) => { urls.push(url); return new Response(bytes) }) as unknown as typeof fetch
    const model = spec(sha256(bytes))
    assert.deepEqual(await fetchModelFiles(model, { root, fetchFn }), ['model.onnx', 'tokenizer.json', 'tokenizer_config.json'])
    assert.ok(urls.every((url) => url.includes(`/resolve/${model.revision}/`)))
    assert.ok(modelFilesPresent(model, root))
    assert.ok(await hasModelFiles(model, root))
    // Already there: nothing to download
    assert.deepEqual(await fetchModelFiles(model, { root, fetchFn: fakeFetch }), [])
  })

  test('with the wrong SHA-256 are refused', async () => {
    await assert.rejects(fetchModelFiles(spec('0'.repeat(64)), { root: path.join(root, 'other'), fetchFn: fakeFetch }), /SHA-256/)
  })

  test('that changed on disk no longer count as there', async () => {
    const model = spec(sha256(bytes))
    const file = path.join(root, 'fake-model', 'model.onnx')
    assert.equal((await readFile(file)).length, bytes.length)
    await writeFile(file, 'tampered')
    assert.equal(await hasModelFiles(model, root), false)
  })
})

// The real model, when its files are here (`pnpm models:fetch`; CI fetches them)
describe('the ONNX embedder', { skip: !modelFilesPresent(EMBEDDING_MODEL) && 'no model files: pnpm models:fetch' }, () => {
  test('makes unit vectors that put related texts near each other', async () => {
    const model = await createOnnxEmbedder(EMBEDDING_MODEL)
    assert.equal(model.model, EMBEDDING_MODEL.id)
    const [react, frontend, nurse] = await model.embed(['React frontend developer', 'Frontend engineer, TypeScript and React', 'Registered nurse, night shift'], 'document')
    assert.equal(react.length, 384)
    const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, i) => sum + value * b[i], 0)
    assert.ok(Math.abs(dot(react, react) - 1) < 1e-4)
    assert.ok(dot(react, frontend) > dot(react, nurse) + 0.3)

    // The same text gives the same vector, alone or with others
    const [alone] = await model.embed(['React frontend developer'], 'document')
    assert.ok(dot(alone, react) > 0.9999)

    // A long text is read in pieces
    const long = await model.embedLong('I build React apps. '.repeat(300))
    assert.ok(Math.abs(dot(long, long) - 1) < 1e-4)
    assert.ok(dot(long, react) > 0.4)
  })
})
