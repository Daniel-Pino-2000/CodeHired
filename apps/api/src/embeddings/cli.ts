// `pnpm embed`: embeds the listed jobs that have no vector yet, or whose text changed, into the
// database in DATABASE_URL (#233). The Ingest workflow runs it after each ingestion, on GitHub's
// runner (on the CPU). Needs the model files: `pnpm models:fetch`.
//
//   pnpm embed              every job that is due
//   pnpm embed --limit=500  at most 500 jobs this run
//   pnpm embed --max-minutes=10  no new batch after 10 minutes (the rest waits for the next run)
import { appendFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { db } from '../db/database.js'
import { runMigrations } from '../db/migrations.js'
import { createOnnxEmbedder } from './embedder.js'
import { modelFilesPresent, modelsRoot } from './files.js'
import { EMBEDDING_MODEL } from './models.js'
import { describeRemoval } from './remove-old-vectors.js'
import { syncJobVectors } from './sync.js'

function positiveArg (name: string): number | undefined {
  const arg = process.argv.slice(2).find((value) => value.startsWith(`--${name}=`))
  if (!arg) return undefined
  const value = Number(arg.slice(name.length + 3))
  if (!(Number.isInteger(value) && value > 0)) {
    console.error(`--${name} must be a positive whole number`)
    process.exit(2)
  }
  return value
}
const limit = positiveArg('limit')
const maxMinutes = positiveArg('max-minutes')

if (!modelFilesPresent(EMBEDDING_MODEL)) {
  console.error(`No ${EMBEDDING_MODEL.id} files in ${modelsRoot()}: run \`pnpm --filter @codehired/api models:fetch\` first`)
  process.exit(1)
}

const applied = await runMigrations()
if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}`)

const embedder = await createOnnxEmbedder(EMBEDDING_MODEL, { threads: availableParallelism() })
console.log(`Loaded ${embedder.model} in ${embedder.load.importMs + embedder.load.loadMs} ms (${availableParallelism()} threads)`)

const summary = await syncJobVectors(embedder, { limit, maxMs: maxMinutes === undefined ? undefined : maxMinutes * 60_000 })
const line = `Embeddings: ${summary.embedded} jobs embedded, ${summary.deleted} vectors of unlisted jobs deleted, ` +
  `${summary.total} listed jobs have a vector, ${summary.remaining} still to do (${summary.model}, ${(summary.durationMs / 1000).toFixed(1)}s, longest write ${summary.longestWriteMs.toFixed(0)} ms)`
console.log(line)
const removalLine = summary.oldVectors && describeRemoval(summary.oldVectors)
if (removalLine) console.log(removalLine)

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n## Embeddings\n\n${line}\n${removalLine ? `\n${removalLine}\n` : ''}`)
}

db.close()
