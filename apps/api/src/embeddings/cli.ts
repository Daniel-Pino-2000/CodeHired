// `pnpm embed`: embeds the listed jobs that have no vector yet, or whose text changed, into the
// database in DATABASE_URL (#233). The Ingest workflow runs it after each ingestion, on GitHub's
// runner (on the CPU). Needs the model files: `pnpm models:fetch`.
//
//   pnpm embed              every job that is due
//   pnpm embed --limit=500  at most 500 jobs this run
import { appendFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { db } from '../db/database.js'
import { runMigrations } from '../db/migrations.js'
import { createOnnxEmbedder } from './embedder.js'
import { modelFilesPresent, modelsRoot } from './files.js'
import { EMBEDDING_MODEL } from './models.js'
import { syncJobVectors } from './sync.js'

const limitArg = process.argv.slice(2).find((arg) => arg.startsWith('--limit='))
const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : undefined
if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
  console.error('--limit must be a positive whole number')
  process.exit(2)
}

if (!modelFilesPresent(EMBEDDING_MODEL)) {
  console.error(`No ${EMBEDDING_MODEL.id} files in ${modelsRoot()}: run \`pnpm --filter @codehired/api models:fetch\` first`)
  process.exit(1)
}

const applied = await runMigrations()
if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}`)

const embedder = await createOnnxEmbedder(EMBEDDING_MODEL, { threads: availableParallelism() })
console.log(`Loaded ${embedder.model} in ${embedder.load.importMs + embedder.load.loadMs} ms (${availableParallelism()} threads)`)

const summary = await syncJobVectors(embedder, { limit })
const line = `Embeddings: ${summary.embedded} jobs embedded, ${summary.deleted} vectors of unlisted jobs deleted, ` +
  `${summary.total} listed jobs have a vector, ${summary.remaining} still to do (${summary.model}, ${(summary.durationMs / 1000).toFixed(1)}s)`
console.log(line)

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n## Embeddings\n\n${line}\n`)
}

db.close()
