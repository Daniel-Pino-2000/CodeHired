// `pnpm eval:matching`: the matching eval (#233). Loads the real jobs in evals/matching/jobs.json
// into an in-memory database, embeds them with each model in models.ts whose files are here
// (`pnpm models:fetch --all`), and ranks them for every case in cases.json with the code the API
// runs:
//
// - resumes: keyword (the profile's skills as an FTS5 OR query, ranked by bm25), fit (the fit
//   score, "Recommended for you", #133), embedding (nearest to the resume's vector) and combined
//   (embedding and fit fused by reciprocal rank);
// - search queries: keyword (GET /jobs?text=...&sort=relevance), semantic (nearest to the query's
//   vector) and hybrid (the two fused).
//
// Then prints precision@10 from the labels in labels.json, as the Markdown tables in
// docs/agent_eval.md. Calls no hosted model and needs no network.
//
//   pnpm eval:matching                         the tables
//   pnpm eval:matching --pool=pool.json        also writes every top-10 job without a label, to label
//   pnpm eval:matching --models=all-MiniLM-L6-v2
process.env.DATABASE_URL = ':memory:'

const { readFile, writeFile } = await import('node:fs/promises')
const { availableParallelism } = await import('node:os')
const { createHash } = await import('node:crypto')
const { db } = await import('../db/database.js')
const { runMigrations } = await import('../db/migrations.js')
const { JobModel } = await import('../models/job.js')
const { EmbeddingModel } = await import('../models/embedding.js')
const { RecommendationModel } = await import('../models/recommendation.js')
const { fuse, rankByVector } = await import('../models/matching.js')
const { toFtsQuery } = await import('../utils/search.js')
const { LISTED } = await import('../models/listed.js')
const { createOnnxEmbedder } = await import('./embedder.js')
const { modelFilesPresent } = await import('./files.js')
const { MODELS } = await import('./models.js')
const { syncJobVectors } = await import('./sync.js')

type Level = import('../types.js').Level
type Workplace = import('../types.js').Workplace

interface EvalJob {
  id: string
  title: string
  company: string
  location: string
  workplace: Workplace
  level: Level
  employmentType: import('../types.js').EmploymentType
  salaryMin: number | null
  salaryMax: number | null
  currency: string
  technologies: string[]
  description: string
  createdAt: string
}
interface ResumeCase { id: string, text: string, relevantWhen: string, profile: { skills: string[], levels: Level[], workplaces: Workplace[] } }
interface QueryCase { id: string, text: string, relevantWhen: string }
// case id -> job id -> 1 (relevant) or 0
type Labels = Record<string, Record<string, 0 | 1>>

const K = 10
const DIR = new URL('../../evals/matching/', import.meta.url)
const args = process.argv.slice(2)
const poolArg = args.find((arg) => arg.startsWith('--pool='))?.slice('--pool='.length)
const modelsArg = args.find((arg) => arg.startsWith('--models='))?.slice('--models='.length)

const readJson = async <T>(name: string): Promise<T> => JSON.parse(await readFile(new URL(name, DIR), 'utf8')) as T
const { jobs } = await readJson<{ jobs: EvalJob[] }>('jobs.json')
const { resumes, queries } = await readJson<{ resumes: ResumeCase[], queries: QueryCase[] }>('cases.json')
let labels: Labels = {}
try {
  labels = await readJson<Labels>('labels.json')
} catch {
  // No labels yet: --pool lists every job to label
}

await runMigrations()
for (let start = 0; start < jobs.length; start += 200) {
  await db.batch(jobs.slice(start, start + 200).map((job) => JobModel.insertStatement({ ...job, state: null })), 'write')
}

// Method name -> case id -> top-K job ids
const results = new Map<string, Map<string, string[]>>()
const record = (method: string, caseId: string, ids: readonly string[]) => {
  if (!results.has(method)) results.set(method, new Map())
  results.get(method)!.set(caseId, ids.slice(0, K))
}

// The profile's skills, any of them, ranked by bm25 with the weights of GET /jobs
async function keywordForSkills (skills: readonly string[]): Promise<string[]> {
  const match = skills.map((skill) => toFtsQuery(skill)).filter((query) => query !== null).join(' OR ')
  const { rows } = await db.execute({
    sql: `
      SELECT jobs.id FROM jobs_fts JOIN jobs ON jobs.rowid = jobs_fts.rowid
      WHERE jobs_fts MATCH ? AND ${LISTED.join(' AND ')}
      ORDER BY bm25(jobs_fts, 10.0, 6.0, 1.0, 4.0), jobs.created_at DESC, jobs.id LIMIT 300
    `,
    args: [match]
  })
  return rows.map((row) => String(row.id))
}

const keywordForQuery = async (text: string) =>
  (await JobModel.getAll({ text, sort: 'relevance', limit: 300, offset: 0 })).data.map(({ id }) => id)

for (const resume of resumes) {
  record('keyword', resume.id, await keywordForSkills(resume.profile.skills))
  record('fit', resume.id, (await RecommendationModel.ranked(resume.profile, {})).map(({ id }) => id))
}
const keywordByQuery = new Map<string, string[]>()
for (const query of queries) {
  keywordByQuery.set(query.id, await keywordForQuery(query.text))
  record('keyword', query.id, keywordByQuery.get(query.id)!)
}

const names = (modelsArg ? modelsArg.split(',') : Object.keys(MODELS)) as Array<keyof typeof MODELS>
const timings: string[] = []
for (const name of names) {
  const model = MODELS[name]
  if (!model) throw new Error(`Unknown model ${name}`)
  if (!modelFilesPresent(model)) {
    console.error(`Skipping ${name}: no model files (pnpm models:fetch --all)`)
    continue
  }
  const embedder = await createOnnxEmbedder(model, { threads: availableParallelism() })
  const sync = await syncJobVectors(embedder, { logger: { info: () => {} } })
  timings.push(`${name}: ${sync.embedded} jobs embedded in ${(sync.durationMs / 1000).toFixed(1)} s (${availableParallelism()} threads)`)

  for (const resume of resumes) {
    const vector = await embedder.embedLong(resume.text)
    record(`embedding (${name})`, resume.id, (await rankByVector(embedder.model, vector, resume.profile, {}, 'embedding')).ids)
    record(`combined (${name})`, resume.id, (await rankByVector(embedder.model, vector, resume.profile, {}, 'combined')).ids)
  }
  for (const query of queries) {
    const [vector] = await embedder.embed([query.text], 'query')
    const semantic = (await EmbeddingModel.nearestJobs(embedder.model, vector)).map(({ id }) => id)
    record(`semantic (${name})`, query.id, semantic)
    record(`hybrid (${name})`, query.id, fuse([semantic, keywordByQuery.get(query.id)!]))
  }
}

// Every top-K job without a label
const unlabelled = new Map<string, Set<string>>()
for (const byCase of results.values()) {
  for (const [caseId, ids] of byCase) {
    for (const id of ids) {
      if (labels[caseId]?.[id] === undefined) {
        if (!unlabelled.has(caseId)) unlabelled.set(caseId, new Set())
        unlabelled.get(caseId)!.add(id)
      }
    }
  }
}

if (poolArg) {
  // In an order that says nothing of which method found the job
  const byId = new Map(jobs.map((job) => [job.id, job]))
  const order = (caseId: string, id: string) => createHash('sha256').update(`${caseId}:${id}`).digest('hex')
  const pool = [...resumes, ...queries].map((item) => ({
    case: item.id,
    relevantWhen: item.relevantWhen,
    jobs: [...(unlabelled.get(item.id) ?? [])].sort((a, b) => order(item.id, a).localeCompare(order(item.id, b))).map((id) => {
      const job = byId.get(id)!
      return { id, title: job.title, company: job.company, level: job.level, workplace: job.workplace, technologies: job.technologies.join(', '), start: job.description.slice(0, 400) }
    })
  }))
  await writeFile(poolArg, JSON.stringify(pool, null, 2))
  console.log(`Wrote ${[...unlabelled.values()].reduce((sum, ids) => sum + ids.size, 0)} jobs to label to ${poolArg}`)
}

const precision = (caseId: string, ids: readonly string[]) => ids.slice(0, K).filter((id) => labels[caseId]?.[id] === 1).length / K
const fmt = (value: number) => value.toFixed(2)

function table (cases: ReadonlyArray<{ id: string }>, methods: string[]) {
  const rows = [`| Case | ${methods.join(' | ')} |`, `|---|${methods.map(() => '---:').join('|')}|`]
  const sums = methods.map(() => 0)
  for (const item of cases) {
    const values = methods.map((method, index) => {
      const value = precision(item.id, results.get(method)?.get(item.id) ?? [])
      sums[index] += value
      return value
    })
    rows.push(`| ${item.id} | ${values.map(fmt).join(' | ')} |`)
  }
  rows.push(`| **Mean** | ${sums.map((sum) => `**${fmt(sum / cases.length)}**`).join(' | ')} |`)
  return rows.join('\n')
}

const methods = [...results.keys()]
const resumeMethods = methods.filter((method) => /^(keyword|fit|embedding|combined)/.test(method) && [...(results.get(method)?.keys() ?? [])].some((id) => resumes.some((r) => r.id === id)))
const queryMethods = methods.filter((method) => /^(keyword|semantic|hybrid)/.test(method))

const missing = [...unlabelled.values()].reduce((sum, ids) => sum + ids.size, 0)
console.log(`\nPrecision@${K}, resumes (${resumes.length} fictional resumes x ${jobs.length} real jobs)\n`)
console.log(table(resumes, resumeMethods))
console.log(`\nPrecision@${K}, search queries (${queries.length})\n`)
console.log(table(queries, queryMethods))
console.log(`\n${timings.join('\n')}`)
if (missing > 0) {
  console.log(`\n${missing} top-${K} jobs have no label: they count as not relevant. Run with --pool=<file> to list them.`)
  process.exitCode = 1
}
db.close()
