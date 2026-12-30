import { createShortWriter, type ShortWriter } from '../db/short-writes.js'
import { JobTaggingModel, type StoredTags } from '../models/job-tagging.js'
import { MAX_TECHNOLOGIES, TAGGING_RULES, tagTechnologies } from './technologies.js'

// Tags the stored jobs again when the technology dictionary or the way it is matched changes (#359).
// A job its source still lists gets new tags by itself, because they are part of its content hash.
// Sources that show each posting only once (Adzuna, Jooble, JSearch) never send it again, so those
// jobs kept the tags of the day they were imported.
//
// Every import runs this. With the rules unchanged since the last complete pass it reads one row.
// Otherwise it goes through the open jobs in order and remembers how far it got: it may stop at any
// point (`maxMs`, a failure) and the next import continues.

export interface RetagSummary {
  // Jobs looked at and jobs that got a tag, in this run
  checked: number
  retagged: number
  // False when the next run has to go on
  finished: boolean
}

export interface RetagOptions {
  // Jobs read at a time
  pageSize?: number
  // No new page after this long
  maxMs?: number
  now?: () => number
  // What the tags come from; tests pass their own
  rules?: string
  tag?: (text: string) => string[]
  writer?: ShortWriter
}

// The stored tags with the ones the text has now. Tags are only added: some came from the source
// itself, and nothing says which.
export function withNewTags ({ title, description, technologies }: StoredTags, tag: (text: string) => string[]): string[] {
  return [...new Set([...technologies, ...tag(`${title}\n${description}`)])].slice(0, Math.max(MAX_TECHNOLOGIES, technologies.length))
}

export async function retagJobs ({
  pageSize = 500,
  maxMs = 3 * 60_000,
  now = Date.now,
  rules = TAGGING_RULES,
  tag = tagTechnologies,
  writer = createShortWriter()
}: RetagOptions = {}): Promise<RetagSummary> {
  const started = now()
  const summary: RetagSummary = { checked: 0, retagged: 0, finished: true }
  const progress = await JobTaggingModel.progress()
  if (progress?.rules === rules && progress.finished) return summary

  let last = progress?.rules === rules ? progress.lastRowid : 0
  for (;;) {
    const jobs = await JobTaggingModel.openJobsAfter(last, pageSize)
    if (jobs.length === 0) break
    const changed = jobs.flatMap((job) => {
      const technologies = withNewTags(job, tag)
      return technologies.length > job.technologies.length ? [{ ...job, technologies, before: job.technologies }] : []
    })
    const written = await writer.write(changed.map((job) => JobTaggingModel.updateStatement(job.rowid, job.before, job.technologies)))
    summary.checked += jobs.length
    summary.retagged += written.reduce((total, rows) => total + (rows > 0 ? 1 : 0), 0)
    last = jobs[jobs.length - 1].rowid
    // After the page's writes: a run that stops in between does the page again, which changes nothing
    await JobTaggingModel.saveProgress(rules, last, false)
    if (now() - started >= maxMs) return { ...summary, finished: false }
  }
  await JobTaggingModel.saveProgress(rules, last, true)
  return summary
}
