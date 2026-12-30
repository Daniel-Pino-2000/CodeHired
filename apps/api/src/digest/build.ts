// The daily digest's content (#134): plain code first, model last.
//
// 1. The new jobs (first seen in a window) that use the profile's skills and, when the user has
//    saved searches (#22), match at least one of them, ranked with the shared fit score (#133), and
//    the best `SHORTLIST_SIZE` of them kept.
// 2. Each shortlisted posting's requirements as the agent read them, once per job for every user
//    (`agent_job_requirements`, #151), compared with the profile in code (utils/requirements.ts).
// 3. Sections assembled from those results: worth applying, ruled out by a quoted requirement, and
//    good scores whose posting the agent hasn't read yet. No model writes any of it.
import { db } from '../db/database.js'
import { technologyLabel } from '../ingest/technologies.js'
import { ProfileModel } from '../models/profile.js'
import { RecommendationModel, type RankFilters } from '../models/recommendation.js'
import { SavedSearchModel } from '../models/saved-search.js'
import { jobFiltersSchema } from '../schemas/job.js'
import type { DigestJob, DigestResponse, FitVerdict, QuotedRequirement, RecommendedJob } from '../types.js'
import { NOT_READ, type Education } from '../utils/degrees.js'
import { either, scoreFit, type FitCandidate } from '../utils/fit.js'
import { acceptedInstead, decide, findingsFor, jobRequirementsSchema, labelFor, scoreVerdict, unanswered, type Finding, type JobRequirements } from '../utils/requirements.js'

// Postings per user the digest looks at closely: the agent reads at most this many per digest
export const SHORTLIST_SIZE = 10
export const MAX_WORTH_APPLYING = 3
export const MAX_RULED_OUT = 3
export const MAX_NOT_CHECKED = 3
// The agent keeps a reading this long (RequirementsStore's ttl)
const READING_TTL_SECONDS = 30 * 24 * 3600

const GOOD: ReadonlySet<FitVerdict> = new Set(['strong', 'possible'])

// What the digest compares jobs with, for the email and the Today view alike: built only here, so
// the two can't disagree about a job (#375)
export async function candidateOf (userId: number): Promise<FitCandidate> {
  const profile = await ProfileModel.get(userId)
  return {
    skills: profile.skills,
    levels: profile.desiredLevels,
    workplaces: profile.desiredWorkplaces,
    location: profile.location,
    yearsOfExperience: profile.yearsOfExperience,
    otherSkills: profile.otherSkills,
    workAuthorization: profile.workAuthorization
  }
}

// The user's saved searches (#22) as job filters. The profile's skills say what the user works
// with; these say what else they want (a place, a salary, a company...), so a new job must match
// one of them too. A search that no longer reads as filters (saved before a filter changed) is
// skipped rather than dropping every job.
export async function searchFilters (userId: number): Promise<RankFilters[]> {
  return (await SavedSearchModel.getAll(userId)).flatMap(({ filters }) => {
    const parsed = jobFiltersSchema.safeParse(filters)
    if (!parsed.success) return []
    const { sort: _sort, limit: _limit, offset: _offset, ...rest } = parsed.data
    return [rest]
  })
}

// The best new jobs for the candidate: the jobs first seen in (since, until] that use their
// skills and match one of `searches` (when there are any), best fit first, and how many there were
export async function shortlist (candidate: FitCandidate, since: string, until: string, now: Date, searches: readonly RankFilters[] = [], limit = SHORTLIST_SIZE) {
  const { data, total } = await RecommendationModel.rank(candidate, {}, limit, 0, now, { since, until, anyOf: searches })
  return { jobs: data, total }
}

// The newest reading of each job the agent has, by job id. Keyed by job only: the API doesn't
// hash descriptions the way the agent does, and the agent replaces a job's older readings when it
// reads an edited posting.
export async function readingsFor (ids: readonly string[], now: Date): Promise<Map<string, JobRequirements>> {
  const readings = new Map<string, JobRequirements>()
  if (ids.length === 0) return readings
  const { rows } = await db.execute({
    sql: `
      SELECT job_id, findings FROM agent_job_requirements
      WHERE job_id IN (${ids.map(() => '?').join(', ')}) AND extracted_at >= ?
      ORDER BY extracted_at DESC
    `,
    args: [...ids, now.getTime() / 1000 - READING_TTL_SECONDS]
  })
  for (const row of rows) {
    const id = String(row.job_id)
    if (readings.has(id)) continue
    try {
      const parsed = jobRequirementsSchema.safeParse(JSON.parse(String(row.findings)))
      // Stored by an agent version whose shape no longer reads: as if unread
      if (parsed.success) readings.set(id, parsed.data)
    } catch {}
  }
  return readings
}

const quoted = ({ category, requirement, quote }: Finding): QuotedRequirement => ({ category, requirement, quote })

function skillsLine (job: RecommendedJob) {
  const { matchedSkills, missingSkills } = job.fit
  const parts = []
  if (matchedSkills.length > 0) parts.push(`uses ${matchedSkills.map(technologyLabel).join(', ')}`)
  if (missingSkills.length > 0) parts.push(`also asks for ${missingSkills.map(technologyLabel).join(', ')}`)
  return parts.join('; ')
}

function why (job: RecommendedJob, verdict: FitVerdict, findings: readonly Finding[] = []) {
  const score = job.fit.score === null ? '' : ` (${job.fit.score}/100)`
  const skills = skillsLine(job)
  return `${labelFor(verdict, job.fit.score, findings)}${score}${skills ? `: ${skills}` : ''}.`
}

// The digest of the ranked jobs, in its sections
export async function assemble (candidate: FitCandidate, ranked: readonly RecommendedJob[], now: Date, education: Education = NOT_READ) {
  const readings = await readingsFor(ranked.map(({ id }) => id), now)
  const worthApplying: DigestJob[] = []
  const ruledOut: DigestJob[] = []
  const notChecked: DigestJob[] = []

  for (const listed of ranked) {
    const reading = readings.get(listed.id)
    if (!reading) {
      const band = scoreVerdict(listed.fit.score)
      if (GOOD.has(band)) notChecked.push({ ...listed, verdict: null, why: why(listed, band), ruledOutBy: null, toCheck: [] })
      continue
    }

    const findings = findingsFor(reading.requirements, candidate, education, now, listed)
    // The fit check's score: without the skills whose choice the user meets another way (#357). The
    // shortlist was ranked by the posting's technologies alone, and keeps that order
    const leftOut = acceptedInstead(listed, findings, candidate)
    const technologies = listed.technologies.filter((slug) => !leftOut.includes(slug))
    const job = leftOut.length === 0 ? listed : { ...listed, fit: scoreFit({ ...listed, technologies }, candidate) }
    const band = scoreVerdict(job.fit.score)
    const mismatch = job.fit.workplaceMatch === 'mismatch'
      ? `the job is ${job.workplace}, you want ${either(candidate.workplaces)}.`
      : null
    const { verdict, cappedBy } = decide(job.fit.score, findings, mismatch)
    // Required, and the profile can't tell: the user should look before applying (#319: any of them,
    // a language as much as a clearance, as in the fit check)
    const toCheck = unanswered(findings).map(quoted)

    if (GOOD.has(verdict)) {
      worthApplying.push({ ...job, verdict, why: why(job, verdict, findings), ruledOutBy: null, toCheck })
    } else if (GOOD.has(band) && cappedBy) {
      ruledOut.push({ ...job, verdict, why: why(job, band), ruledOutBy: quoted(cappedBy), toCheck })
    }
  }

  return {
    worthApplying: worthApplying.slice(0, MAX_WORTH_APPLYING),
    ruledOut: ruledOut.slice(0, MAX_RULED_OUT),
    notChecked: notChecked.slice(0, MAX_NOT_CHECKED)
  }
}

export const isEmpty = (digest: Pick<DigestResponse, 'worthApplying' | 'ruledOut' | 'notChecked'>) =>
  digest.worthApplying.length + digest.ruledOut.length + digest.notChecked.length === 0

// GET /me/today: the digest of the jobs first seen in (since, until], built on request
export async function buildDigest (candidate: FitCandidate, searches: readonly RankFilters[], since: string, until: string, now: Date, education: Education = NOT_READ): Promise<Omit<DigestResponse, 'toConfirm'>> {
  const savedSearches = searches.length
  if (candidate.skills.length === 0) {
    return { since, until, needsSkills: true, savedSearches, total: 0, worthApplying: [], ruledOut: [], notChecked: [] }
  }
  const { jobs, total } = await shortlist(candidate, since, until, now, searches)
  return { since, until, needsSkills: false, savedSearches, total, ...(await assemble(candidate, jobs, now, education)) }
}
