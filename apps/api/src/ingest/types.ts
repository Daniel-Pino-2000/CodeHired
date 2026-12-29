import type { NormalizedJobInput } from './schema.js'

export type Logger = Pick<Console, 'info' | 'warn' | 'error'>

// How the source must be credited wherever its jobs are shown
export interface Attribution {
  // Shown as "via {label}" on job cards and "Found on {label}" on the job page
  label: string
  // The source's home page
  url: string
  // Where its terms of use (or the API docs that stand in for them) live, linked from /sources
  termsUrl?: string
  // A label the terms require on every job shown (Adzuna: "Jobs by Adzuna" linked to adzuna.com)
  credit?: SourceCredit
}

export interface SourceCredit {
  text: string
  url: string
}

// What a source made of many boards tells the runner about them, filled in while it fetches
export interface BoardTally {
  // Boards that gave nothing this run
  skipped: number
  // Boards asked for a second time after they answered 429 or a server error
  retried: number
  // `source_id` prefixes ("token:") of the skipped boards that may well still be open: they were
  // not read, so their jobs must not count as missed for this run
  unreadPrefixes: string[]
}

// What the runner hands to `fetchJobs`
export interface FetchContext {
  // Where to report problems that do not end the run, like one company's board being down
  logger: Logger
  // Where board sources count their skipped and retried boards (absent when called by a test)
  boards?: BoardTally
  // A partial result: part of the source could not be read but the rest was (one search of
  // several failed). Shown in the run's summary without failing the run (absent in tests).
  warnings?: string[]
}

// One external job source: an ATS board, a jobs API, a remote board... Adapters only fetch and
// map; validation, deduplication and writing to the database are the runner's job.
export interface Source<RawJob = unknown> {
  // Stored in `jobs.source`, and what `pnpm ingest --source=<id>` matches
  id: string
  name: string
  attribution: Attribution
  // Which copy is listed when several sources have the same job: lower wins (`SOURCE_PRIORITY`)
  priority?: number
  // The company's own board: a posting is removed when the role is filled, so a listed job is open
  // whatever its date, and is not closed for its age
  listsOnlyOpenJobs?: boolean
  // Fictional data (the fixture source): never part of a full run, never sent to a hosted database,
  // never closed for its age (its dates are fixed in a file)
  devOnly?: boolean
  // The source only gives a snippet of the description (Adzuna, JSearch): the job page then sends
  // candidates to the original posting to read the rest
  snippetOnly?: boolean
  // A run fetches only the newest postings (a quota-limited search API), so a job a run did not
  // see may well still be open: such jobs are closed for their age only, never for missed runs
  seesOnlyRecentJobs?: boolean
  // How many days a job of such a source stays listed after it was posted or last seen, whichever
  // is later: nobody tells us when one closes, so this is how long its postings were found to last
  // (docs/data-sources.md). A job with a closing date of its own keeps the general limit
  // (`MAX_JOB_AGE_DAYS`) instead, and so do the jobs of a source that sets no number.
  closeAfterDays?: number
  // The source lists one remote opening once per place, each copy under its own id and city
  // (Adzuna, #266). Its remote copies of a job are then one opening, and copies of a job spread
  // over many states (`MIN_STATES_FOR_REMOTE`) are taken for one remote job.
  copiesRemoteJobsPerPlace?: boolean
  // Environment variables the source needs, like an API key. A full run skips the source while
  // any is unset; naming it with `--source=` is then an error.
  requiredEnv?: readonly string[]
  // How often the source may be fetched, from its terms or our own rules (docs/data-sources.md):
  // `pnpm ingest --due` skips it until this many hours have passed since its last run started.
  // Unset means every scheduled run may fetch it.
  minHoursBetweenRuns?: number
  // Throwing ends the run as 'failed'; a source made of many boards should skip a broken one instead
  fetchJobs (context: FetchContext): AsyncIterable<RawJob>
  // May throw: the runner counts it as a failed job and moves on
  normalize (raw: RawJob): NormalizedJobInput
}
