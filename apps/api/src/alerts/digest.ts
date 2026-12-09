// The job alert digest (#22): after each scheduled ingestion, every saved search that is due (a
// day, or a week, since it was last checked) gets one email listing the jobs CodeHired first saw
// since then. One email per search, so its unsubscribe link removes exactly that alert.
import { db } from '../db/database.js'
import type { CallBudget } from '../ingest/budget.js'
import { JOB_COLUMNS, jobFilterClauses, jobsFrom, toJob } from '../models/job.js'
import { type DueSearch, SavedSearchModel } from '../models/saved-search.js'
import { jobFiltersSchema } from '../schemas/job.js'
import { toIsoSeconds } from '../utils/dates.js'
import { renderAlertEmail } from './email.js'
import type { Mailer } from './mailer.js'

// Jobs listed in one email; the rest are behind the link to the search
export const MAX_JOBS_PER_EMAIL = 10

const POSTED_WITHIN_WORDS: Record<string, string> = { '24h': 'the last day', '7d': 'the last week', '30d': 'the last month' }

// What an alert searches for, in words: `"react developer", typescript, remote`
export function alertLabel (filters: Record<string, string>) {
  const words = Object.entries(filters).flatMap(([key, value]) => {
    if (key === 'text') return [`"${value}"`]
    if (key === 'minSalary') return [`$${Number(value).toLocaleString('en-US')}+`]
    if (key === 'hasSalary') return value === 'true' ? ['with a salary'] : []
    if (key === 'postedWithin') return POSTED_WITHIN_WORDS[value] ? [`posted in ${POSTED_WITHIN_WORDS[value]}`] : []
    return [value.split(',').join(' or ')]
  })
  return words.join(', ') || 'all jobs'
}

// Listed jobs matching the search that CodeHired first saw in (since, until]
export async function newJobsFor (filters: Record<string, string>, since: string, until: string, now: Date) {
  const { sort: _sort, limit: _limit, offset: _offset, ...parsed } = jobFiltersSchema.parse(filters)
  const { where, args, match } = jobFilterClauses(parsed, now)
  where.push('jobs.first_seen_at > @since', 'jobs.first_seen_at <= @until')
  const whereClause = `WHERE ${where.join(' AND ')}`
  const from = jobsFrom(match)
  const queryArgs = { ...args, since, until }

  const [count, page] = await db.batch([
    { sql: `SELECT COUNT(*) AS total FROM ${from} ${whereClause}`, args: queryArgs },
    {
      sql: `SELECT ${JOB_COLUMNS} FROM ${from} ${whereClause} ORDER BY jobs.first_seen_at DESC, jobs.id LIMIT @limit`,
      args: { ...queryArgs, limit: MAX_JOBS_PER_EMAIL }
    }
  ], 'read')
  return { jobs: page.rows.map(toJob), total: Number(count.rows[0].total) }
}

export interface DigestOptions {
  mailer: Mailer
  // `https://codehired.example`, no trailing slash: where the links in the emails point
  siteUrl: string
  // One call per email sent (the provider's free quota)
  budget: CallBudget
  now?: Date
  // Find the new jobs, send nothing and move no cursor
  dryRun?: boolean
  log?: (line: string) => void
}

export interface DigestSummary {
  due: number
  sent: number
  // Due, with no new jobs: checked, no email
  empty: number
  failed: number
  // Left for the next run: the email quota ran out
  deferred: number
}

export function alertUrls (siteUrl: string, search: Pick<DueSearch, 'filters' | 'unsubscribeToken'>) {
  const token = encodeURIComponent(search.unsubscribeToken)
  return {
    searchUrl: `${siteUrl}/search?${new URLSearchParams(search.filters)}`,
    // The web page asks before unsubscribing; the header link is the one-click POST (RFC 8058)
    unsubscribeUrl: `${siteUrl}/unsubscribe?token=${token}`,
    oneClickUrl: `${siteUrl}/api/alerts/unsubscribe?token=${token}`
  }
}

export async function runAlertDigest ({ mailer, siteUrl, budget, now = new Date(), dryRun = false, log = () => {} }: DigestOptions): Promise<DigestSummary> {
  const until = toIsoSeconds(now)
  const due = await SavedSearchModel.due(now)
  const summary: DigestSummary = { due: due.length, sent: 0, empty: 0, failed: 0, deferred: 0 }

  for (const search of due) {
    const { jobs, total } = await newJobsFor(search.filters, search.lastCheckedAt, until, now)
    const label = alertLabel(search.filters)
    if (total === 0) {
      summary.empty++
      if (!dryRun) await SavedSearchModel.markChecked(search.id, until)
      continue
    }
    if (dryRun) {
      summary.sent++
      log(`alert ${search.id}: ${total} new for ${label} (dry run, not sent)`)
      continue
    }
    if (!(await budget.take())) {
      summary.deferred = due.length - summary.sent - summary.empty - summary.failed
      log(`Email quota reached: ${summary.deferred} alerts left for the next run`)
      break
    }

    const { searchUrl, unsubscribeUrl, oneClickUrl } = alertUrls(siteUrl, search)
    const email = renderAlertEmail({ name: search.name, label, jobs, total, searchUrl, unsubscribeUrl, siteUrl })
    try {
      await mailer.send({
        to: search.email,
        ...email,
        headers: {
          'List-Unsubscribe': `<${oneClickUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
        }
      })
      // Only after it was sent: a failed email is retried on the next run, with the same jobs
      await SavedSearchModel.markChecked(search.id, until)
      summary.sent++
      log(`alert ${search.id}: sent, ${total} new for ${label}`)
    } catch (error) {
      summary.failed++
      log(`alert ${search.id}: failed, ${(error as Error).message}`)
      // The mailer can't send anything this run (Gmail's refresh token was revoked): the rest wait
      if ((error as { fatal?: boolean }).fatal) {
        summary.deferred = due.length - summary.sent - summary.empty - summary.failed
        if (summary.deferred > 0) log(`Stopped: ${summary.deferred} alerts left for the next run`)
        break
      }
    }
  }

  return summary
}
