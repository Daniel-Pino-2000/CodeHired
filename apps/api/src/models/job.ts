import { randomUUID } from 'node:crypto'
import type { InStatement, InValue, Row } from '@libsql/client'
import { CONFIG } from '../config.js'
import { db } from '../db/database.js'
import { createShortWriter, type ShortWriter } from '../db/short-writes.js'
import { REMOTE_PLACE } from '../ingest/dedupe.js'
import type { NormalizedJob } from '../ingest/schema.js'
import { getSource } from '../ingest/sources/index.js'
import { POSTED_WITHIN_HOURS, type Job, type JobDetail, type JobFilters, type JobSort, type JobSource, type Paginated } from '../types.js'
import { toIsoSeconds } from '../utils/dates.js'
import { sanitizeDescriptionHtml } from '../utils/sanitize.js'
import { toFtsQuery } from '../utils/search.js'
import { CompanyModel } from './company.js'
import { LISTED } from './listed.js'

export interface SourceStats {
  source: string
  // Open and listed: not closed, not a copy of another source's job
  listed: number
  // Open but hidden behind the same opening from a higher-priority source
  duplicates: number
  // Inserted by the source's runs in the last 24 hours
  newToday: number
}

export interface DatabaseStats {
  total: number
  listed: number
  duplicates: number
  closed: number
  // The database file
  bytes: number | null
  // The part of it that holds nothing and is filled again before the file grows; null when unknown
  freeBytes: number | null
  sources: SourceStats[]
}

interface JobRow {
  id: string
  title: string
  company: string
  location: string
  workplace: Job['workplace']
  level: Job['level']
  employment_type: Job['employmentType']
  salary_min: number | null
  salary_max: number | null
  // Missing until migration 032 ran
  salary_read_as?: Job['salaryReadAs']
  currency: string
  technologies: string
  description_text: string
  created_at: string
  posted_at: string | null
  closes_at: string | null
  source: string
  source_url: string | null
  publisher: string | null
  // From the companies JOIN (JOBS_WITH_COMPANY)
  company_id: number | null
  company_name: string | null
  company_slug: string | null
  company_logo_url: string | null
}

// A job from a source, and how its salary was read when the source gave none (#360)
export type StoredJob = NormalizedJob & { salaryReadAs: Job['salaryReadAs'] }

export type NewJob = Omit<Job, 'id' | 'salaryReadAs' | 'createdAt' | 'postedAt' | 'closesAt' | 'source' | 'descriptionIsSnippet' | 'reportsClosing' | 'companyProfile'>

// Every job column plus its company's. `companies` shares only `id` with `jobs`, so columns
// of `jobs` can stay unqualified in WHERE clauses, but `id` cannot.
export const JOBS_WITH_COMPANY = `
  jobs LEFT JOIN companies ON companies.id = jobs.company_id
`
export const JOB_COLUMNS = `
  jobs.*, companies.name AS company_name, companies.slug AS company_slug, companies.logo_url AS company_logo_url
`
// The same, narrowed by a text search: only jobs whose words match (migration 005). The index's
// columns share names with `jobs` (title, company, description_text, technologies), so those
// must be qualified wherever this is used.
const MATCHING_JOBS_WITH_COMPANY = `
  jobs_fts JOIN jobs ON jobs.rowid = jobs_fts.rowid
  LEFT JOIN companies ON companies.id = jobs.company_id
`

// Adzuna sends at most 500 characters and Jooble about 290. JSearch cuts some descriptions short
// but sends most of them whole: a longer text is a posting, not a preview (#359).
export const PREVIEW_MAX_CHARS = 600

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

// The highest salary a job states: the top of its range, or its only number
const TOP_SALARY = 'COALESCE(salary_max, salary_min)'

// bm25 weights per indexed column, in the order of migration 005: a word in the title counts
// most, then the company and the technologies, then the description
const RELEVANCE = 'bm25(jobs_fts, 10.0, 6.0, 1.0, 4.0)'

// `id` last, so pages never overlap when the other keys tie
const ORDER_BY: Record<Exclude<JobSort, 'relevance'>, string> = {
  newest: 'created_at DESC, jobs.id',
  // Jobs without a salary come after every job with one, newest first among equals
  salary_desc: `${TOP_SALARY} IS NULL, ${TOP_SALARY} DESC, created_at DESC, jobs.id`
}

// Without a text search there is nothing to rank: newest first
const listOrder = (sort: JobSort) => ORDER_BY[sort === 'relevance' ? 'newest' : sort]
// In a text search, `score` is the job's bm25: lower is a better match
const searchOrder = (sort: JobSort) => (sort === 'relevance' ? `score, ${ORDER_BY.newest}` : ORDER_BY[sort])

// Up to this many matches, looking each one up in `jobs` reads less than walking the index of the
// listed jobs (migration 033), which is about 750 pages for 17,600 jobs
export const FEW_MATCHES = 500

// Rows of `jobs` or `job_sources` without a posting URL (the seed) have no source to show
function toJobSource (row: { source: string, source_url: string | null, publisher: string | null }): JobSource | null {
  if (!row.source_url) return null
  const attribution = getSource(row.source)?.attribution
  return {
    id: row.source,
    name: attribution?.label ?? row.source,
    publisher: row.publisher,
    url: row.source_url,
    credit: attribution?.credit ?? null
  }
}

export function toJob (row: Row): Job {
  const job = row as unknown as JobRow

  return {
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    workplace: job.workplace,
    level: job.level,
    employmentType: job.employment_type,
    salaryMin: job.salary_min,
    salaryMax: job.salary_max,
    salaryReadAs: job.salary_read_as ?? null,
    currency: job.currency,
    technologies: JSON.parse(job.technologies) as string[],
    description: job.description_text,
    descriptionIsSnippet: getSource(job.source)?.snippetOnly ?? false,
    reportsClosing: !getSource(job.source)?.seesOnlyRecentJobs,
    createdAt: job.created_at,
    postedAt: job.posted_at,
    closesAt: job.closes_at ?? null,
    source: toJobSource(job),
    companyProfile: job.company_id !== null && job.company_slug !== null
      ? { id: Number(job.company_id), name: job.company_name!, slug: job.company_slug, logoUrl: job.company_logo_url }
      : null
  }
}

// The WHERE conditions (and their named arguments) of GET /jobs filters: every filter narrows the
// list, combined with AND. `match` is the FTS5 query when there is text to search: the query must
// then read from MATCHING_JOBS_WITH_COMPANY.
export function jobFilterClauses ({
  text,
  technology,
  level,
  workplace,
  employmentType,
  postedWithin,
  state,
  minSalary,
  hasSalary,
  source,
  company
}: Omit<JobFilters, 'sort' | 'limit' | 'offset'>, now: Date = new Date()) {
  // Jobs that disappeared from their source stay in the table but are no longer listed, and
  // an opening listed by several sources is shown once
  const where: string[] = [...LISTED]
  const args: Record<string, InValue> = {}

  // Every word in the title, company, description or technologies (FTS5). Text with nothing
  // searchable in it ("!!") filters nothing.
  const match = text ? toFtsQuery(text) : null
  if (match) {
    where.push('jobs_fts MATCH @match')
    args.match = match
  }
  if (technology?.length) {
    const names = technology.map((slug, index) => {
      args[`technology${index}`] = slug
      return `@technology${index}`
    })
    where.push(`EXISTS (SELECT 1 FROM json_each(jobs.technologies) WHERE lower(value) IN (${names.join(', ')}))`)
  }
  // Each list filter: the job's column is any of the values
  const anyOf = (column: string, name: string, values: readonly string[] | undefined) => {
    if (!values?.length) return
    const names = values.map((value, index) => {
      args[`${name}${index}`] = value
      return `@${name}${index}`
    })
    where.push(`jobs.${column} IN (${names.join(', ')})`)
  }
  anyOf('level', 'level', level)
  anyOf('workplace', 'workplace', workplace)
  anyOf('employment_type', 'employmentType', employmentType)
  if (postedWithin) {
    // `created_at` is the posting date, or when CodeHired first saw the job
    where.push('created_at >= @postedSince')
    args.postedSince = toIsoSeconds(new Date(now.getTime() - POSTED_WITHIN_HOURS[postedWithin] * HOUR_MS))
  }
  if (state) {
    where.push('state = @state')
    args.state = state
  }
  // The top of the range is what a candidate can reach; a job with only one number uses it
  if (minSalary !== undefined) {
    where.push(`${TOP_SALARY} >= @minSalary`)
    args.minSalary = minSalary
  }
  if (hasSalary) {
    where.push(`${TOP_SALARY} IS NOT NULL`)
  }
  if (source) {
    where.push('source = @source')
    args.source = source
  }
  if (company) {
    where.push('companies.slug = @company')
    args.company = company
  }

  return { where, args, match }
}

// `WITH` clause for a text search: `found` is every listed job that matches, with what the sorts
// compare and its rowid (`job`).
//
// The rows of `jobs` hold whole descriptions, and reading the row of every match took up to 13
// seconds on Turso when they were not in its memory (#424). So the words and the ranking come from
// the full-text index, and everything else from the index of the listed jobs: only the jobs of the
// page are then read from the table. That index is not ordered by rowid, so it is walked whole;
// with few matches their rows are read instead. `size` comes first in both halves, so the half that
// does not apply stops there. INDEXED BY: for some filters (source, company) SQLite would pick an
// index that leads back to the rows.
function searchClauses ({ text: _text, ...filters }: Omit<JobFilters, 'sort' | 'limit' | 'offset'>, match: string, sort: JobSort, now: Date) {
  const { where, args } = jobFilterClauses(filters, now)
  const columns = 'jobs.rowid AS job, jobs.id, created_at, salary_min, salary_max, score'
  const company = filters.company ? 'JOIN companies ON companies.id = jobs.company_id' : ''
  return {
    args: { ...args, match },
    found: `
      WITH matches AS MATERIALIZED (
        SELECT rowid AS job, ${sort === 'relevance' ? RELEVANCE : 'NULL'} AS score FROM jobs_fts WHERE jobs_fts MATCH @match
      ),
      size AS MATERIALIZED (SELECT COUNT(*) AS matches FROM matches),
      found AS MATERIALIZED (
        SELECT ${columns}
        FROM size CROSS JOIN matches CROSS JOIN jobs ON jobs.rowid = matches.job ${company}
        WHERE size.matches <= ${FEW_MATCHES} AND ${where.join(' AND ')}
        UNION ALL
        SELECT ${columns}
        FROM size CROSS JOIN jobs INDEXED BY idx_jobs_listed CROSS JOIN matches ON matches.job = jobs.rowid ${company}
        WHERE size.matches > ${FEW_MATCHES} AND ${where.join(' AND ')}
      )
    `
  }
}

// FROM clause for jobFilterClauses' conditions
export const jobsFrom = (match: string | null) => (match ? MATCHING_JOBS_WITH_COMPANY : JOBS_WITH_COMPANY)

// The same for a query that only counts: the company is joined only when a filter names it, since
// every listed job would otherwise be looked up in `companies` for nothing (#415)
const countedFrom = ({ company }: Pick<JobFilters, 'company'>) => (company ? JOBS_WITH_COMPANY : 'jobs')

export class JobModel {
  // Every filter narrows the list (they combine with AND)
  static async getAll ({ sort = 'newest', limit, offset, ...filters }: JobFilters, now: Date = new Date()): Promise<Paginated<Job>> {
    const match = filters.text ? toFtsQuery(filters.text) : null
    if (match) return JobModel.search(filters, match, { sort, limit, offset }, now)

    const { where, args } = jobFilterClauses(filters, now)
    const whereClause = `WHERE ${where.join(' AND ')}`

    // Both queries in one round trip (matters with a hosted database)
    const [countResult, pageResult] = await db.batch([
      { sql: `SELECT COUNT(*) AS total FROM ${countedFrom(filters)} ${whereClause}`, args },
      {
        sql: `SELECT ${JOB_COLUMNS} FROM ${JOBS_WITH_COMPANY} ${whereClause} ORDER BY ${listOrder(sort)} LIMIT @limit OFFSET @offset`,
        args: { ...args, limit, offset }
      }
    ], 'read')

    return {
      data: pageResult.rows.map(toJob),
      total: Number(countResult.rows[0].total),
      limit,
      offset
    }
  }

  // The total and the page in one statement, so the matches are looked for once. The total is a row
  // of its own, which the page's jobs are joined to: past the last page it comes back without a job.
  private static async search (
    filters: Omit<JobFilters, 'sort' | 'limit' | 'offset'>,
    match: string,
    { sort, limit, offset }: { sort: JobSort, limit: number, offset: number },
    now: Date
  ): Promise<Paginated<Job>> {
    const { found, args } = searchClauses(filters, match, sort, now)
    const { rows } = await db.execute({
      // `found` is called `jobs` where it is sorted, so that both ORDER BY are the same text
      sql: `
        ${found}
        SELECT counted.total, ${JOB_COLUMNS}
        FROM (SELECT COUNT(*) AS total FROM found) AS counted
        LEFT JOIN (
          SELECT job, score FROM found AS jobs ORDER BY ${searchOrder(sort)} LIMIT @limit OFFSET @offset
        ) AS page
        LEFT JOIN jobs ON jobs.rowid = page.job
        LEFT JOIN companies ON companies.id = jobs.company_id
        ORDER BY ${searchOrder(sort)}
      `,
      args: { ...args, limit, offset }
    })

    return {
      data: rows.filter((row) => row.id !== null).map(toJob),
      total: Number(rows[0].total),
      limit,
      offset
    }
  }

  // The ids of the best keyword matches for the filters' text, best first, at most `limit`: the
  // keyword half of search by meaning (#233), in the same order as `getAll` with `relevance`
  static async searchIds ({ sort: _sort, limit: _limit, offset: _offset, ...filters }: JobFilters, limit: number, now: Date = new Date()): Promise<string[]> {
    const match = filters.text ? toFtsQuery(filters.text) : null
    if (match === null) return []
    const { found, args } = searchClauses(filters, match, 'relevance', now)
    const { rows } = await db.execute({
      sql: `${found} SELECT id FROM found AS jobs ORDER BY ${searchOrder('relevance')} LIMIT @limit`,
      args: { ...args, limit }
    })
    return rows.map((row) => String(row.id))
  }

  // Closed jobs and copies can still be opened from an old link; seed jobs only where they are listed
  static async getById (id: string): Promise<JobDetail | undefined> {
    const seed = CONFIG.IS_LOCAL_DATABASE ? '' : "AND source <> 'seed'"
    const [jobResult, sourcesResult] = await db.batch([
      { sql: `SELECT ${JOB_COLUMNS} FROM ${JOBS_WITH_COMPANY} WHERE jobs.id = ? ${seed}`, args: [id] },
      // Where else the same opening is posted: every row of the group but the job itself
      {
        sql: `
          SELECT job_sources.source, job_sources.source_url, job_sources.publisher
          FROM job_sources JOIN jobs ON jobs.id = job_sources.job_id
          WHERE job_sources.job_id = ?
            AND NOT (job_sources.source = jobs.source AND job_sources.source_id = jobs.source_id)
          ORDER BY job_sources.source, job_sources.source_id
        `,
        args: [id]
      }
    ], 'read')

    const [row] = jobResult.rows
    if (!row) return undefined

    const alsoPostedOn = sourcesResult.rows
      .map((source) => toJobSource(source as unknown as Parameters<typeof toJobSource>[0]))
      .filter((source) => source !== null)

    // Sanitized again on the way out, so rows written before ingestion sanitized (or by any other
    // path) are never served raw. Cheap: one description per request.
    const descriptionHtml = sanitizeDescriptionHtml(row.description_html as string | null)

    const job = toJob(row)
    const previewOnly = job.descriptionIsSnippet && job.description.length <= PREVIEW_MAX_CHARS

    return { ...job, descriptionHtml, alsoPostedOn, previewOnly }
  }

  // The INSERT on its own, so callers can run many of them in one batch
  // Jobs created here (the seed, POST /jobs later) are their own source: `source` keeps its
  // default of 'seed' and `source_id` is the job id
  static insertStatement (job: NewJob & { id?: string, createdAt?: string, state?: string | null }): InStatement {
    return {
      sql: `
        INSERT INTO jobs (id, source_id, title, company, location, state, workplace, remote, level,
                          employment_type, salary_min, salary_max, currency, technologies,
                          description_text, posted_at, last_seen_at, created_at, first_seen_at)
        VALUES (@id, @id, @title, @company, @location, @state, @workplace, @workplace = 'remote', @level,
                @employmentType, @salaryMin, @salaryMax, @currency, @technologies,
                @description, @createdAt, @createdAt, @createdAt, @createdAt)
      `,
      args: {
        id: job.id ?? randomUUID(),
        title: job.title,
        company: job.company,
        location: job.location,
        state: job.state ?? null,
        workplace: job.workplace,
        level: job.level,
        employmentType: job.employmentType,
        salaryMin: job.salaryMin,
        salaryMax: job.salaryMax,
        currency: job.currency,
        technologies: JSON.stringify(job.technologies),
        description: job.description,
        createdAt: job.createdAt ?? toIsoSeconds()
      }
    }
  }

  // `content_hash` of every job a source has stored and whether it is closed, keyed by `source_id`
  static async getStored (source: string): Promise<Map<string, { hash: string | null, closed: boolean }>> {
    const { rows } = await db.execute({
      sql: 'SELECT source_id, content_hash, closed_at IS NOT NULL AS closed FROM jobs WHERE source = ?',
      args: [source]
    })
    return new Map(rows.map((row) => [String(row.source_id), { hash: row.content_hash as string | null, closed: Number(row.closed) === 1 }]))
  }

  // Inserts a job from an external source, or overwrites the stored copy when it already exists.
  // `created_at` is only set on insert: the posting date when the source has one, otherwise the
  // first time CodeHired saw the job. `first_seen_at` is always that first time (job alerts, #22).
  static upsertStatement (source: string, job: StoredJob, contentHash: string, seenAt: string, fingerprint: string): InStatement {
    return {
      sql: `
        INSERT INTO jobs (id, source, source_id, source_url, publisher, title, company, location,
                          city, state, country, remote, workplace, level, employment_type,
                          salary_min, salary_max, salary_read_as, currency, technologies, description_text,
                          description_html, posted_at, closes_at, content_hash, fingerprint, last_seen_at, created_at,
                          first_seen_at)
        VALUES (@id, @source, @sourceId, @sourceUrl, @publisher, @title, @company, @location,
                @city, @state, @country, @remote, @workplace, @level, @employmentType,
                @salaryMin, @salaryMax, @salaryReadAs, @currency, @technologies, @description,
                @descriptionHtml, @postedAt, @closesAt, @contentHash, @fingerprint, @seenAt, COALESCE(@postedAt, @seenAt),
                @seenAt)
        ON CONFLICT (source, source_id) DO UPDATE SET
          source_url       = excluded.source_url,
          publisher        = excluded.publisher,
          title            = excluded.title,
          company          = excluded.company,
          location         = excluded.location,
          city             = excluded.city,
          state            = excluded.state,
          country          = excluded.country,
          remote           = excluded.remote,
          workplace        = excluded.workplace,
          level            = excluded.level,
          employment_type  = excluded.employment_type,
          salary_min       = excluded.salary_min,
          salary_max       = excluded.salary_max,
          salary_read_as   = excluded.salary_read_as,
          currency         = excluded.currency,
          technologies     = excluded.technologies,
          description_text = excluded.description_text,
          description_html = excluded.description_html,
          posted_at        = excluded.posted_at,
          closes_at        = excluded.closes_at,
          content_hash     = excluded.content_hash,
          fingerprint      = excluded.fingerprint,
          last_seen_at     = excluded.last_seen_at,
          closed_at        = NULL
      `,
      args: {
        id: randomUUID(),
        source,
        sourceId: job.sourceId,
        sourceUrl: job.sourceUrl,
        publisher: job.publisher,
        title: job.title,
        company: job.company,
        location: job.location,
        city: job.city,
        state: job.state,
        country: job.country,
        remote: job.remote ? 1 : 0,
        workplace: job.workplace,
        level: job.level,
        employmentType: job.employmentType,
        salaryMin: job.salaryMin,
        salaryMax: job.salaryMax,
        salaryReadAs: job.salaryReadAs,
        currency: job.currency,
        technologies: JSON.stringify(job.technologies),
        description: job.description,
        descriptionHtml: job.descriptionHtml,
        postedAt: job.postedAt,
        closesAt: job.closesAt,
        contentHash,
        fingerprint,
        seenAt
      }
    }
  }

  // The job is still listed and has not changed: only record that it was seen. The fingerprint is
  // refreshed too, since jobs stored before fingerprints existed have none. `closed_at` is only
  // named for a job that is `closed`: naming it makes SQLite write the job's row in
  // idx_jobs_listed again, even when the value stays NULL, for every job of every import (#415).
  static touchStatement (source: string, sourceId: string, seenAt: string, fingerprint: string, closed: boolean): InStatement {
    return {
      sql: `UPDATE jobs SET last_seen_at = ?, fingerprint = ?${closed ? ', closed_at = NULL' : ''} WHERE source = ? AND source_id = ?`,
      args: [seenAt, fingerprint, source, sourceId]
    }
  }

  // The open jobs of boards that could not be read this run (rate limited, down): their last
  // sighting moves to this run, so one failed read is not counted as a missed run. `prefixes` are
  // `source_id` prefixes ending in ":".
  static async markUnread (source: string, prefixes: readonly string[], seenAt: string, writer: ShortWriter = createShortWriter()) {
    await writer.write(`unread ${source} boards`, prefixes.map((prefix) => ({
      // The range from "token:" up to "token;" (the next character), so the unique index on
      // (source, source_id) is used instead of reading every job of the source
      sql: 'UPDATE jobs SET last_seen_at = ? WHERE source = ? AND closed_at IS NULL AND source_id >= ? AND source_id < ?',
      args: [seenAt, source, prefix, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)]
    })))
  }

  // Closes the open jobs of a source that its last `runs` successful runs (`runId` counts as one)
  // did not see, the ones whose application deadline has passed and, unless `maxPostedAt` is null,
  // the ones posted before it. With `maxSeenAt` (sources that never report a closing, #364), a
  // job's age counts from its posting or its last sighting, whichever is later, and the limit is
  // `maxSeenAt`, or `maxPostedAt` for a job that states its own closing date. Returns how many. The
  // reading, which goes through every job of the source, is done before anything is locked (#354).
  static async closeStale (source: string, { runId, runs, maxPostedAt, maxSeenAt = null, now }: {
    runId: number
    // Null: only the age rule applies (sources whose runs only see the newest postings)
    runs: number | null
    maxPostedAt: string | null
    maxSeenAt?: string | null
    now: string
  }, writer: ShortWriter = createShortWriter()): Promise<number> {
    const { rows } = await db.execute({
      sql: `
        SELECT id FROM jobs
        WHERE source = @source AND closed_at IS NULL AND (
          (@offset IS NOT NULL AND last_seen_at < (
            SELECT started_at FROM ingestion_runs
            WHERE source = @source AND (status = 'succeeded' OR id = @runId)
            ORDER BY started_at DESC, id DESC
            LIMIT 1 OFFSET COALESCE(@offset, 0)
          ))
          OR (@maxSeenAt IS NULL AND COALESCE(posted_at, created_at) < @maxPostedAt)
          OR MAX(COALESCE(posted_at, created_at), last_seen_at)
             < CASE WHEN closes_at IS NULL THEN @maxSeenAt ELSE @maxPostedAt END
          OR closes_at <= @now
        )
      `,
      // Fewer runs than `runs` so far: the subquery is NULL and only the age rule applies
      args: { source, runId, offset: runs === null ? null : runs - 1, maxPostedAt, maxSeenAt, now }
    })
    await writer.write(`close ${source} jobs`, rows.map((row) => ({
      sql: 'UPDATE jobs SET closed_at = ? WHERE id = ?',
      args: [now, row.id]
    })))
    return rows.length
  }

  // Deletes jobs closed before `closedBefore`. Jobs created here (the seed) are never deleted.
  static async deleteClosed (closedBefore: string, writer: ShortWriter = createShortWriter()): Promise<number> {
    const { rows } = await db.execute({
      sql: "SELECT id FROM jobs WHERE closed_at < ? AND source <> 'seed'",
      args: [closedBefore]
    })
    await writer.write('delete closed jobs', rows.map((row) => ({ sql: 'DELETE FROM jobs WHERE id = ?', args: [row.id] })))
    return rows.length
  }

  // Open jobs of `sources` (sources that list one remote opening once per place) whose copies of
  // the same opening (company and title) are spread over at least `minStates` states: each copy
  // becomes remote, shown as "Remote (US)", with a remote fingerprint so that rebuildDuplicates
  // lists it once. City and state are kept, so the spread is still seen on the next run. The
  // content hash is kept too: a later run that sees the same copy only touches it (#266).
  static async markSpreadAsRemote (sources: readonly string[], minStates: number, writer: ShortWriter = createShortWriter()): Promise<number> {
    if (sources.length === 0) return 0
    // The fingerprint up to its second "|": "company|title" (see `fingerprint` in ingest/dedupe.ts)
    const opening = "substr(fingerprint, 1, instr(fingerprint, '|') + instr(substr(fingerprint, instr(fingerprint, '|') + 1), '|') - 1)"
    const [rowsAffected] = await writer.write('mark copies remote', [{
      sql: `
        WITH copies AS (
          SELECT id, source, state, ${opening} AS opening
          FROM jobs
          WHERE closed_at IS NULL AND fingerprint IS NOT NULL AND source IN (${sources.map(() => '?').join(', ')})
        ),
        spread AS (
          SELECT source, opening FROM copies
          GROUP BY source, opening
          HAVING COUNT(DISTINCT state) >= ?
        )
        UPDATE jobs
        SET remote = 1, workplace = 'remote', location = 'Remote (US)', fingerprint = copies.opening || '|' || ?
        FROM copies JOIN spread ON spread.source = copies.source AND spread.opening = copies.opening
        WHERE copies.id = jobs.id AND jobs.fingerprint <> copies.opening || '|' || ?
      `,
      args: [...sources, minStates, REMOTE_PLACE, REMOTE_PLACE]
    }])
    return rowsAffected
  }

  // Groups the open jobs by fingerprint and keeps one listed per group: the one from the source
  // with the lowest priority number, then the oldest. Copies from other sources point to it with
  // `duplicate_of`; copies from the canonical job's own source stay listed, since one board
  // posting the same title twice in a city usually means two openings. Then rebuilds
  // `job_sources`. Everything is recomputed, so a canonical job that closes hands over to the next.
  // The exception is a remote job from a source that lists one remote opening once per place
  // (`perPlaceSources`): its copies are one opening (#266).
  //
  // Only the rows that change are written, in short transactions (#354): clearing and writing every
  // row again held the database for seconds. An interrupted run leaves some rows as they were, and
  // the next one compares again. Nothing else writes these columns, so the reads stay true.
  static async rebuildDuplicates (priorities: ReadonlyMap<string, number>, defaultPriority: number, perPlaceSources: readonly string[] = [], writer: ShortWriter = createShortWriter()) {
    const cases = [...priorities].map(() => 'WHEN ? THEN ?').join(' ')
    const priority = cases ? `CASE source ${cases} ELSE ? END` : '?'
    const priorityArgs = [...[...priorities].flat(), defaultPriority]
    const perPlace = perPlaceSources.length > 0
      ? `OR (ranked.source IN (${perPlaceSources.map(() => '?').join(', ')}) AND jobs.fingerprint LIKE ?)`
      : ''
    const perPlaceArgs = perPlaceSources.length > 0 ? [...perPlaceSources, `%|${REMOTE_PLACE}`] : []

    // What `duplicate_of` should be, compared with what it is, in a read
    const { rows: changed } = await db.execute({
      sql: `
        WITH ranked AS (
          SELECT id, source,
                 first_value(id) OVER copies AS canonical_id,
                 first_value(source) OVER copies AS canonical_source
          FROM jobs
          WHERE closed_at IS NULL AND fingerprint IS NOT NULL
          WINDOW copies AS (PARTITION BY fingerprint ORDER BY ${priority}, created_at, id)
        ),
        copies AS (
          SELECT ranked.id, ranked.canonical_id
          FROM ranked JOIN jobs ON jobs.id = ranked.id
          WHERE ranked.id <> ranked.canonical_id
            AND (ranked.source <> ranked.canonical_source ${perPlace})
        )
        SELECT jobs.id, copies.canonical_id
        FROM jobs LEFT JOIN copies ON copies.id = jobs.id
        WHERE jobs.duplicate_of IS NOT copies.canonical_id
        -- Jobs to list again first: an opening is then never without a listed job in between
        ORDER BY copies.canonical_id IS NOT NULL
      `,
      args: [...priorityArgs, ...perPlaceArgs]
    })
    await writer.write('duplicates', changed.map((row) => ({
      sql: 'UPDATE jobs SET duplicate_of = ? WHERE id = ?',
      args: [row.canonical_id, row.id]
    })))

    const WANTED_SOURCES = `
      SELECT COALESCE(duplicate_of, id) AS job_id, source, source_id, source_url, publisher, last_seen_at
      FROM jobs
      WHERE closed_at IS NULL AND source_id IS NOT NULL
    `
    const { rows: gone } = await db.execute(`
      SELECT source, source_id FROM job_sources
      EXCEPT SELECT source, source_id FROM (${WANTED_SOURCES})
    `)
    // `last_seen_at` alone is no reason to write a row again: it moves on every run and nothing
    // reads it here (`jobs` has the current one)
    const { rows: stale } = await db.execute(`
      SELECT wanted.source, wanted.source_id
      FROM (${WANTED_SOURCES}) AS wanted
      LEFT JOIN job_sources ON job_sources.source = wanted.source AND job_sources.source_id = wanted.source_id
      WHERE job_sources.job_id IS NOT wanted.job_id
         OR job_sources.source_url IS NOT wanted.source_url
         OR job_sources.publisher IS NOT wanted.publisher
    `)
    await writer.write('job sources', [
      ...gone.map((row) => ({
        sql: 'DELETE FROM job_sources WHERE source = ? AND source_id = ?',
        args: [row.source, row.source_id]
      })),
      ...stale.map((row) => ({
        sql: `INSERT OR REPLACE INTO job_sources (job_id, source, source_id, source_url, publisher, last_seen_at)
              ${WANTED_SOURCES} AND source = ? AND source_id = ?`,
        args: [row.source, row.source_id]
      }))
    ])
  }

  // What the database holds, to keep an eye on the hosting free tier and on each source's share
  static async stats ({ now = new Date() }: { now?: Date } = {}): Promise<DatabaseStats> {
    const { rows: [counts] } = await db.execute(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(closed_at IS NULL AND duplicate_of IS NULL), 0) AS listed,
             COALESCE(SUM(closed_at IS NULL AND duplicate_of IS NOT NULL), 0) AS duplicates,
             COALESCE(SUM(closed_at IS NOT NULL), 0) AS closed
      FROM jobs
    `)
    let bytes: number | null = null
    try {
      const { rows: [size] } = await db.execute('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()')
      bytes = Number(size.bytes)
    } catch {
      // Not every libSQL server exposes the pragmas
    }
    let freeBytes: number | null = null
    try {
      const { rows: [free] } = await db.execute('SELECT freelist_count * page_size AS bytes FROM pragma_freelist_count(), pragma_page_size()')
      freeBytes = Number(free.bytes)
    } catch {
      // As above
    }
    return {
      total: Number(counts.total),
      listed: Number(counts.listed),
      duplicates: Number(counts.duplicates),
      closed: Number(counts.closed),
      bytes,
      freeBytes,
      sources: await JobModel.statsBySource(toIsoSeconds(new Date(now.getTime() - DAY_MS)))
    }
  }

  // Per source, every source that has open jobs or inserted any since `newSince`, most listed
  // first: its open jobs that are listed, the ones hidden as copies of another source's listing,
  // and how many jobs its runs inserted since `newSince` (whether still open or not)
  static async statsBySource (newSince: string): Promise<SourceStats[]> {
    const { rows } = await db.execute({
      sql: `
        SELECT source, SUM(listed) AS listed, SUM(duplicates) AS duplicates, SUM(inserted) AS inserted
        FROM (
          SELECT source,
                 closed_at IS NULL AND duplicate_of IS NULL AS listed,
                 closed_at IS NULL AND duplicate_of IS NOT NULL AS duplicates,
                 0 AS inserted
          FROM jobs
          UNION ALL
          SELECT source, 0, 0, inserted FROM ingestion_runs WHERE started_at >= ?
        )
        GROUP BY source
        HAVING SUM(listed) + SUM(duplicates) + SUM(inserted) > 0
        ORDER BY SUM(listed) DESC, source
      `,
      args: [newSince]
    })
    return rows.map((row) => ({
      source: String(row.source),
      listed: Number(row.listed),
      duplicates: Number(row.duplicates),
      newToday: Number(row.inserted)
    }))
  }

  static async create (job: NewJob & { createdAt?: string, state?: string | null }): Promise<Job> {
    const id = randomUUID()
    await db.execute(JobModel.insertStatement({ ...job, id }))
    await CompanyModel.linkJobs()
    return (await JobModel.getById(id))!
  }

  static async count (): Promise<number> {
    const { rows } = await db.execute('SELECT COUNT(*) AS total FROM jobs')
    return Number(rows[0].total)
  }
}
