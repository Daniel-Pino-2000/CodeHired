import type { InStatement } from '@libsql/client'
import type { z } from 'zod'
import { createShortWriter, describeWrite, type ShortWriter } from '../db/short-writes.js'
import { CompanyModel } from '../models/company.js'
import { IngestionRunModel, type RunCounts } from '../models/ingestion-run.js'
import { COMPANIES } from './companies.js'
import { JobModel, type StoredJob } from '../models/job.js'
import { toIsoSeconds } from '../utils/dates.js'
import { fingerprint, MIN_STATES_FOR_REMOTE, SOURCE_PRIORITY } from './dedupe.js'
import { contentHash, refineWorkplace } from './normalize.js'
import { normalizedJobSchema, type NormalizedJob } from './schema.js'
import { SOURCES } from './sources/index.js'
import { rereadJobs, salaryInText } from './reread.js'
import { MAX_TECHNOLOGIES, tagTechnologies } from './technologies.js'
import type { BoardTally, Logger, Source } from './types.js'

export type { Logger }

const DAY_MS = 24 * 60 * 60 * 1000

// A job that the last 3 successful runs of its source did not see is closed...
export const CLOSE_AFTER_MISSED_RUNS = 3
// ...and so is a job posted more than 45 days ago, still listed or not, unless its source only
// lists open jobs (company boards keep long-running openings with their first posting date) or
// sets a shorter limit of its own (`Source.closeAfterDays`)
export const MAX_JOB_AGE_DAYS = 45
// Closed jobs are deleted 60 days after closing
export const DELETE_CLOSED_AFTER_DAYS = 60

const daysBefore = (now: Date, days: number) => toIsoSeconds(new Date(now.getTime() - days * DAY_MS))

export interface IngestOptions {
  // Fetch, normalize and compare with the database, but write nothing (not even the run)
  dryRun?: boolean
  logger?: Logger
  // Jobs collected before they are written, in one or more short transactions
  batchSize?: number
  writer?: ShortWriter
  // The clock, injected by tests that check expiry
  now?: Date
}

// Names every write that held the database too long, when it happens: an import that stops halfway
// has then said so too (#401)
const createImportWriter = (logger: Logger) =>
  createShortWriter({ onSlow: (write) => logger.warn(`Slow write transaction: ${describeWrite(write)}`) })

export interface RunSummary extends RunCounts {
  source: string
  status: 'succeeded' | 'failed'
  // Already stored with the same content: only `last_seen_at` was touched
  unchanged: number
  error: string | null
  // Company boards that gave nothing this run, and boards asked for a second time (0 for the
  // sources that are not made of boards)
  boardsSkipped: number
  boardsRetried: number
  // What the source could not read in a run that still succeeded (see `FetchContext.warnings`)
  warnings: string[]
  // `ingestion_runs.id`; null for a dry run
  runId: number | null
}

type Change = 'inserted' | 'updated' | 'unchanged'

function describeIssues (error: z.ZodError) {
  return error.issues.map((issue) => `${issue.path.join('.') || 'job'}: ${issue.message}`).join('; ')
}

// The adapter's output, validated. Returns null (and logs why) for a job that has to be skipped.
function normalizeJob<RawJob> (source: Source<RawJob>, raw: RawJob, position: number, logger: Logger): NormalizedJob | null {
  let input: unknown
  try {
    input = source.normalize(raw)
  } catch (error) {
    logger.warn(`[${source.id}] skipped job #${position}: normalize threw: ${(error as Error).message}`)
    return null
  }

  const result = normalizedJobSchema.safeParse(input)
  if (!result.success) {
    const sourceId = (input as { sourceId?: unknown } | null)?.sourceId
    const label = typeof sourceId === 'string' || typeof sourceId === 'number' ? sourceId : `#${position}`
    logger.warn(`[${source.id}] skipped job ${label}: ${describeIssues(result.error)}`)
    return null
  }
  return enrichJob(result.data)
}

// What CodeHired adds to every job, whatever the source: technologies mentioned in the title and
// description (after the ones the source tagged), a hybrid schedule the description states, and
// internships that agree on level and contract: an internship is intern level and an intern-level
// job is an internship, so filtering by either finds the same jobs (#108)
export function enrichJob (job: NormalizedJob): NormalizedJob {
  const mentioned = tagTechnologies(`${job.title}\n${job.description}`)
  const internship = job.level === 'intern' || job.employmentType === 'internship'
  return {
    ...job,
    ...(internship && { level: 'intern', employmentType: 'internship' }),
    technologies: [...new Set([...job.technologies, ...mentioned])].slice(0, MAX_TECHNOLOGIES),
    workplace: refineWorkplace(job.workplace, job.description)
  }
}

// The job as it is stored: when its source gives no salary, with the one its description states
// (#360). Read after the content hash, which is about what the source sent: new salary rules are
// for `rereadJobs`, not a reason to write every job again.
function withSalaryInText (source: Source, job: NormalizedJob): StoredJob {
  if (job.salaryMin !== null || job.salaryMax !== null) return { ...job, salaryReadAs: null }
  const read = salaryInText({ source: source.id, employmentType: job.employmentType, description: job.description })
  if (!read) return { ...job, salaryReadAs: null }
  return { ...job, salaryMin: read.salaryMin, salaryMax: read.salaryMax, currency: 'USD', salaryReadAs: read.readAs }
}

// Fetches every job of one source and stores it: new jobs are inserted, jobs whose content changed
// are updated, and the rest only get `last_seen_at` touched. A failure while fetching ends the run
// as 'failed' but keeps what was already written.
export async function ingestSource<RawJob> (source: Source<RawJob>, options: IngestOptions = {}): Promise<RunSummary> {
  const { dryRun = false, logger = console, batchSize = 100, now = new Date(), writer = createImportWriter(logger) } = options
  const seenAt = toIsoSeconds(now)
  const runId = dryRun ? null : await IngestionRunModel.start(source.id, seenAt)

  const counts = { fetched: 0, inserted: 0, updated: 0, unchanged: 0, failed: 0, closed: 0 }
  let pending: Array<{ statement: InStatement, change: Change }> = []
  let error: string | null = null
  const boards: BoardTally = { skipped: 0, retried: 0, unreadPrefixes: [] }
  const warnings: string[] = []

  // Counted only once written, so a failed run reports what actually reached the database
  async function flush () {
    if (pending.length === 0) return
    const writes = pending
    pending = []
    let counted = 0
    const count = (written: number) => {
      for (const { change } of writes.slice(counted, counted + written)) counts[change]++
      counted += written
    }
    if (dryRun) count(writes.length)
    else await writer.write(`${source.id} jobs`, writes.map((write) => write.statement), count)
  }

  try {
    const storedJobs = await JobModel.getStored(source.id)
    const seen = new Set<string>()

    for await (const raw of source.fetchJobs({ logger, boards, warnings })) {
      counts.fetched++
      const job = normalizeJob(source, raw, counts.fetched, logger)
      if (!job) {
        counts.failed++
        continue
      }
      if (seen.has(job.sourceId)) {
        logger.warn(`[${source.id}] skipped job ${job.sourceId}: listed more than once`)
        counts.failed++
        continue
      }
      seen.add(job.sourceId)

      const hash = contentHash(job)
      const print = fingerprint(job)
      const stored = storedJobs.get(job.sourceId)
      if (!stored) {
        pending.push({ statement: JobModel.upsertStatement(source.id, withSalaryInText(source, job), hash, seenAt, print), change: 'inserted' })
      } else if (stored.hash !== hash) {
        pending.push({ statement: JobModel.upsertStatement(source.id, withSalaryInText(source, job), hash, seenAt, print), change: 'updated' })
      } else {
        pending.push({ statement: JobModel.touchStatement(source.id, job.sourceId, seenAt, print, stored.closed), change: 'unchanged' })
      }

      if (pending.length >= batchSize) await flush()
    }
    await flush()
    // A board that could not be read says nothing about its jobs: they are not "missed"
    if (!dryRun) await JobModel.markUnread(source.id, boards.unreadPrefixes, seenAt, writer)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
    logger.error(`[${source.id}] run failed: ${error}`)
    // Keep the jobs fetched before the failure. A failed write already emptied `pending`.
    await flush().catch(() => {})
  }

  const status = error ? 'failed' : 'succeeded'
  if (runId !== null) {
    // Only a complete run says which jobs are gone
    if (status === 'succeeded') {
      counts.closed = await JobModel.closeStale(source.id, {
        runId,
        runs: source.seesOnlyRecentJobs ? null : CLOSE_AFTER_MISSED_RUNS,
        maxPostedAt: source.devOnly || source.listsOnlyOpenJobs
          ? null
          : daysBefore(now, MAX_JOB_AGE_DAYS),
        maxSeenAt: source.closeAfterDays === undefined ? null : daysBefore(now, source.closeAfterDays),
        now: seenAt
      }, writer)
    }
    await IngestionRunModel.finish(runId, {
      status,
      finishedAt: toIsoSeconds(),
      fetched: counts.fetched,
      inserted: counts.inserted,
      updated: counts.updated,
      failed: counts.failed,
      closed: counts.closed,
      error
    })
  }

  return { source: source.id, status, error, warnings, runId, boardsSkipped: boards.skipped, boardsRetried: boards.retried, ...counts }
}

// One source after the other: a source that fails does not stop the next ones. Then the
// housekeeping that spans sources: old closed jobs are deleted and duplicates are recomputed.
export async function runIngestion (sources: readonly Source[], options: IngestOptions = {}) {
  // One writer for the whole run, so what it learned about the database's speed is kept
  const { dryRun = false, logger = console, now = new Date(), writer = createImportWriter(logger) } = options
  const summaries: RunSummary[] = []
  for (const source of sources) {
    summaries.push(await ingestSource(source, { ...options, now, writer }))
  }
  if (dryRun) return summaries

  const deleted = await JobModel.deleteClosed(daysBefore(now, DELETE_CLOSED_AFTER_DAYS), writer)
  if (deleted > 0) logger.info(`Deleted ${deleted} jobs closed more than ${DELETE_CLOSED_AFTER_DAYS} days ago`)

  // Every known source, so jobs of sources that did not run this time are ranked too
  const priorities = new Map<string, number>()
  const perPlace = new Set<string>()
  for (const source of [...SOURCES, ...sources]) {
    priorities.set(source.id, source.priority ?? SOURCE_PRIORITY.unknown)
    if (source.copiesRemoteJobsPerPlace) perPlace.add(source.id)
  }
  // Every open job, not only this run's: copies stored before #266 are folded too
  const remote = await JobModel.markSpreadAsRemote([...perPlace], MIN_STATES_FOR_REMOTE, writer)
  if (remote > 0) logger.info(`Marked ${remote} copies remote: one opening listed in ${MIN_STATES_FOR_REMOTE} states or more`)
  await JobModel.rebuildDuplicates(priorities, SOURCE_PRIORITY.unknown, [...perPlace], writer)

  // Company pages: the boards CodeHired reads, then a company for every new job
  await CompanyModel.syncKnown(COMPANIES, writer)
  await CompanyModel.linkJobs(writer)

  // Last, and never a reason to fail the run: what is left is done by the next one
  try {
    const rereadStarted = Date.now()
    const { checked, retagged, salaries, finished } = await rereadJobs({ writer })
    if (checked > 0) {
      const seconds = ((Date.now() - rereadStarted) / 1000).toFixed(0)
      logger.info(`New reading rules: of ${checked} stored jobs, ${retagged} got a tag and ${salaries} a new salary, in ${seconds}s${finished ? '' : '; the next run goes on'}`)
    }
  } catch (error) {
    logger.error(`Stored jobs were not all read again: ${(error as Error).message}`)
  }
  if (writer.longest) logger.info(`Longest write transaction: ${describeWrite(writer.longest)}`)
  return summaries
}
