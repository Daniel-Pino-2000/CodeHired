import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import { scoreFit } from '../utils/fit.js'
import type { FitCandidate } from '../utils/fit.js'
import type { JobFilters, JobFit, Level, RecommendationsResponse, Workplace } from '../types.js'
import { JOB_COLUMNS, JOBS_WITH_COMPANY, jobFilterClauses, jobsFrom, toJob } from './job.js'
import { ProfileModel } from './profile.js'

export type RankFilters = Omit<JobFilters, 'sort' | 'limit' | 'offset'>

export interface RankScope {
  since?: string
  until?: string
  ids?: readonly string[]
  // The digest (#134): only jobs that also match at least one of these filter sets (the user's
  // saved searches, #22). Empty or missing: no filter beyond `filters`.
  anyOf?: readonly RankFilters[]
}

export interface Scored {
  id: string
  createdAt: string
  fit: JobFit
}

// Best fit first; among equal scores the newest, then by id so pages never overlap
function byFit (a: Scored, b: Scored) {
  return (b.fit.score ?? -1) - (a.fit.score ?? -1) ||
    (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

// "Recommended for you" (#133): every listed job that uses any of the profile's skills, scored
// with the fit rule and ranked by it. Only the columns the rule reads are fetched for the whole
// list; the full rows only for the page shown. No model is involved.
export class RecommendationModel {
  static async forUser (
    userId: number,
    { limit, offset, ...filters }: Omit<JobFilters, 'sort'>,
    now: Date = new Date()
  ): Promise<RecommendationsResponse> {
    const profile = await ProfileModel.get(userId)
    if (profile.skills.length === 0) return { data: [], total: 0, limit, offset, needsSkills: true }

    const candidate: FitCandidate = {
      skills: profile.skills,
      levels: profile.desiredLevels,
      workplaces: profile.desiredWorkplaces
    }
    return { ...(await RecommendationModel.rank(candidate, filters, limit, offset, now)), needsSkills: false }
  }

  static async rank (
    candidate: FitCandidate,
    filters: RankFilters,
    limit: number,
    offset: number,
    now: Date = new Date(),
    // The daily digest (#134): only jobs CodeHired first saw in (since, until], or only these ids
    { anyOf, ...scope }: RankScope = {}
  ) {
    let ranked: Scored[]
    if (anyOf === undefined || anyOf.length === 0) {
      ranked = await RecommendationModel.scored(candidate, filters, now, scope)
    } else {
      // A job that matches several of the sets is ranked once
      const byId = new Map<string, Scored>()
      for (const set of anyOf) {
        for (const job of await RecommendationModel.scored(candidate, { ...filters, ...set }, now, scope)) byId.set(job.id, job)
      }
      ranked = [...byId.values()]
    }
    ranked.sort(byFit)

    const page = ranked.slice(offset, offset + limit)
    const jobs = await RecommendationModel.jobsById(page.map(({ id }) => id))

    return {
      data: page.flatMap(({ id, fit }) => {
        const job = jobs.get(id)
        return job ? [{ ...toJob(job), fit }] : []
      }),
      total: ranked.length,
      limit,
      offset
    }
  }

  // Every listed job that matches the filters and uses one of the profile's skills, best fit first
  // (the order of "Recommended for you")
  static async ranked (candidate: FitCandidate, filters: RankFilters, now: Date = new Date()): Promise<Scored[]> {
    if (candidate.skills.length === 0) return []
    return (await RecommendationModel.scored(candidate, filters, now, {})).sort(byFit)
  }

  // The full rows of these jobs, by id
  static async rows (ids: string[]) {
    return RecommendationModel.jobsById(ids)
  }

  // Every job that matches the filters and uses one of the profile's skills, with its fit
  private static async scored (candidate: FitCandidate, filters: RankFilters, now: Date, { since, until, ids }: Omit<RankScope, 'anyOf'>): Promise<Scored[]> {
    const { where, args, match } = jobFilterClauses(filters, now)
    if (since !== undefined) {
      where.push('jobs.first_seen_at > @firstSeenAfter')
      args.firstSeenAfter = since
    }
    if (until !== undefined) {
      where.push('jobs.first_seen_at <= @firstSeenUntil')
      args.firstSeenUntil = until
    }
    if (ids !== undefined) {
      if (ids.length === 0) return []
      where.push(`jobs.id IN (${ids.map((id, index) => {
        args[`id${index}`] = id
        return `@id${index}`
      }).join(', ')})`)
    }
    // Jobs that share no technology with the profile have nothing to rank them by
    const skills = candidate.skills.map((slug, index) => {
      args[`skill${index}`] = slug
      return `@skill${index}`
    })
    where.push(`EXISTS (SELECT 1 FROM json_each(jobs.technologies) WHERE lower(value) IN (${skills.join(', ')}))`)

    const { rows } = await db.execute({
      sql: `
        SELECT jobs.id, jobs.title, jobs.level, jobs.workplace, jobs.technologies, jobs.created_at
        FROM ${jobsFrom(match)} WHERE ${where.join(' AND ')}
      `,
      args
    })

    return rows.map((row): Scored => ({
      id: String(row.id),
      createdAt: String(row.created_at),
      fit: scoreFit({
        title: String(row.title),
        technologies: JSON.parse(String(row.technologies)) as string[],
        level: row.level as Level,
        workplace: row.workplace as Workplace
      }, candidate)
    }))
  }

  private static async jobsById (ids: string[]) {
    if (ids.length === 0) return new Map<string, Row>()
    const { rows } = await db.execute({
      sql: `SELECT ${JOB_COLUMNS} FROM ${JOBS_WITH_COMPANY} WHERE jobs.id IN (${ids.map(() => '?').join(', ')})`,
      args: ids
    })
    return new Map(rows.map((row) => [String(row.id), row]))
  }
}
