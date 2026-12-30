import type { InStatement } from '@libsql/client'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'
import { JobRereadingModel, type StoredReading } from '../models/job-rereading.js'
import { readSalary, SALARY_RULES, type ReadSalary } from './salary.js'
import { getSource } from './sources/index.js'
import { MAX_TECHNOLOGIES, TAGGING_RULES, tagTechnologies } from './technologies.js'

// Reads the text of the stored jobs again when the rules for reading it change: the technology
// dictionary (#359) and the salary rules (#360). A job that is imported again is read with the
// rules of the day, but most are not written again: their content did not change, or their source
// shows each posting only once (Adzuna, Jooble, JSearch).
//
// Every import runs this. With the rules unchanged since the last complete pass it reads one row.
// Otherwise it goes through the open jobs in order and remembers how far it got: it may stop at any
// point (`maxMs`, a failure) and the next import continues.

export interface RereadSummary {
  // Jobs looked at, jobs that got a tag, and jobs whose salary was filled in, corrected or removed
  checked: number
  retagged: number
  salaries: number
  // False when the next run has to go on
  finished: boolean
}

export interface RereadOptions {
  // Jobs read at a time
  pageSize?: number
  // No new page after this long
  maxMs?: number
  now?: () => number
  // What the tags and salaries come from; tests pass their own
  rules?: string
  tag?: (text: string) => string[]
  salary?: (job: SalaryText) => ReadSalary | null
  writer?: ShortWriter
}

export type SalaryText = Pick<StoredReading, 'source' | 'employmentType' | 'description'>

export const READING_RULES = `${TAGGING_RULES} ${SALARY_RULES}`

// The salary a job's description states, for a job whose source gives none
export const salaryInText = ({ source, employmentType, description }: SalaryText) =>
  readSalary(description, { cut: getSource(source)?.snippetOnly, partTime: employmentType === 'part-time' })

// The stored tags with the ones the text has now. Tags are only added: some came from the source
// itself, and nothing says which.
export function withNewTags ({ title, description, technologies }: Pick<StoredReading, 'title' | 'description' | 'technologies'>, tag: (text: string) => string[]): string[] {
  return [...new Set([...technologies, ...tag(`${title}\n${description}`)])].slice(0, Math.max(MAX_TECHNOLOGIES, technologies.length))
}

const sameSalary = (a: ReadSalary | null, b: ReadSalary | null) =>
  a?.salaryMin === b?.salaryMin && a?.salaryMax === b?.salaryMax && a?.readAs === b?.readAs

export async function rereadJobs ({
  pageSize = 500,
  maxMs = 3 * 60_000,
  now = Date.now,
  rules = READING_RULES,
  tag = tagTechnologies,
  salary = salaryInText,
  writer = createShortWriter()
}: RereadOptions = {}): Promise<RereadSummary> {
  const started = now()
  const summary: RereadSummary = { checked: 0, retagged: 0, salaries: 0, finished: true }
  const progress = await JobRereadingModel.progress()
  if (progress?.rules === rules && progress.finished) return summary

  const write = async (step: string, statements: InStatement[]) =>
    (await writer.write(step, statements)).filter((rows) => rows > 0).length

  let last = progress?.rules === rules ? progress.lastRowid : 0
  for (;;) {
    const jobs = await JobRereadingModel.openJobsAfter(last, pageSize)
    if (jobs.length === 0) break
    summary.retagged += await write('new tags', jobs.flatMap((job) => {
      const technologies = withNewTags(job, tag)
      return technologies.length > job.technologies.length
        ? [JobRereadingModel.tagsStatement(job.rowid, job.technologies, technologies)]
        : []
    }))
    summary.salaries += await write('new salaries', jobs.flatMap((job) => {
      if (job.salaryFromSource) return []
      const read = salary(job)
      return sameSalary(read, job.salary) ? [] : [JobRereadingModel.salaryStatement(job.rowid, job.salary, read)]
    }))
    summary.checked += jobs.length
    last = jobs[jobs.length - 1].rowid
    // After the page's writes: a run that stops in between does the page again, which changes nothing
    await JobRereadingModel.saveProgress(rules, last, false)
    if (now() - started >= maxMs) return { ...summary, finished: false }
  }
  await JobRereadingModel.saveProgress(rules, last, true)
  return summary
}
