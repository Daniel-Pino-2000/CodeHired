import { z } from 'zod'
import { CONFIG } from '../config.js'
import { US_STATES } from '../ingest/filters.js'
import { EMPLOYMENT_TYPES, JOB_SORTS, LEVELS, POSTED_WITHIN, RESUME_RANKINGS, SEARCH_MODES, WORKPLACES } from '../types.js'

// Query string for GET /jobs. Empty strings (e.g. `?level=`) are treated as "not set".
const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value)

const MAX_SALARY_FILTER = 2_000_000

// As many as a profile can list (schemas/profile.ts)
export const MAX_TECHNOLOGY_FILTER = 20

// What CompanyModel makes slugs of: lowercase letters and digits, single dashes between words
export const COMPANY_SLUG = z.string().trim().toLowerCase().max(120).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)

// Query string for GET /companies
export const companyFiltersSchema = z.object({
  limit: z.coerce.number().int().min(1).max(CONFIG.MAX_COMPANIES_PAGE_SIZE).default(CONFIG.DEFAULT_COMPANIES_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0)
})

// One value, or several separated by commas (`intern,junior`): jobs with any of them. Each value
// must be one of `values`; duplicates count once. Undefined when nothing is left.
function enumList<const T extends readonly [string, ...string[]]> (values: T) {
  return z.preprocess(
    emptyToUndefined,
    z.string().max(values.join(',').length * 2)
      .transform((value) => [...new Set(value.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))])
      .pipe(z.array(z.enum(values)).max(values.length))
      .transform((list) => (list.length > 0 ? list : undefined))
      .optional()
  )
}

export const jobFiltersSchema = z.object({
  text: z.preprocess(emptyToUndefined, z.string().trim().max(100).optional()),
  // One technology, or several separated by commas (`react,typescript`): jobs that use any of them.
  // "Jobs for you" sends a profile's skills this way.
  technology: z.preprocess(
    emptyToUndefined,
    z.string().max(MAX_TECHNOLOGY_FILTER * 51)
      .transform((value) => [...new Set(value.split(',').map((slug) => slug.trim().toLowerCase()).filter(Boolean))])
      .pipe(z.array(z.string().max(50)).max(MAX_TECHNOLOGY_FILTER, `Use at most ${MAX_TECHNOLOGY_FILTER} technologies`))
      .transform((slugs) => (slugs.length > 0 ? slugs : undefined))
      .optional()
  ),
  // Lists like `technology` (`level=intern,junior`). Values inside one filter combine with OR,
  // different filters with AND.
  level: enumList(LEVELS),
  workplace: enumList(WORKPLACES),
  employmentType: enumList(EMPLOYMENT_TYPES),
  // Posted (or first seen) within this window
  postedWithin: z.preprocess(emptyToUndefined, z.enum(POSTED_WITHIN).optional()),
  // Two-letter US state code, any case: `tx`, `TX`
  state: z.preprocess(
    emptyToUndefined,
    z.string().trim().toUpperCase().refine((code) => Object.hasOwn(US_STATES, code), 'Unknown US state code').optional()
  ),
  // Yearly USD. Matches jobs whose range reaches it, so it hides jobs without a salary; leaving it
  // out (the default) lists every job
  minSalary: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(MAX_SALARY_FILTER).optional()),
  // `true`: only jobs that state a salary. `false` is the same as leaving it out
  hasSalary: z.preprocess(emptyToUndefined, z.stringbool().optional()),
  // `jobs.source`: `greenhouse`, `remoteok`... (GET /sources lists them)
  source: z.preprocess(emptyToUndefined, z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,40}$/).optional()),
  // A company's slug (GET /companies lists them)
  company: z.preprocess(emptyToUndefined, COMPANY_SLUG.optional()),
  sort: z.preprocess(emptyToUndefined, z.enum(JOB_SORTS).default('newest')),
  limit: z.coerce.number().int().min(1).max(CONFIG.MAX_PAGE_SIZE).default(CONFIG.DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0)
})

// Query string for GET /me/recommendations: the same filters, always ranked by fit
export const recommendationFiltersSchema = jobFiltersSchema.omit({ sort: true })

// GET /jobs `mode` (#233), apart from the filters: saved searches and alerts keep keyword filters
export const searchModeSchema = z.object({
  mode: z.preprocess(emptyToUndefined, z.enum(SEARCH_MODES).default('keyword'))
})

// Query string for GET /me/matches (#233): the filters, and which ranking
export const matchesFiltersSchema = recommendationFiltersSchema.extend({
  ranking: z.preprocess(emptyToUndefined, z.enum(RESUME_RANKINGS).optional())
})

// Fields every job has, wherever it comes from. Kept without refinements so it can be extended.
export const jobFieldsSchema = z.object({
  title: z.string().trim().min(3).max(120),
  company: z.string().trim().min(2).max(80),
  location: z.string().trim().min(2).max(80),
  workplace: z.enum(WORKPLACES),
  level: z.enum(LEVELS),
  employmentType: z.enum(EMPLOYMENT_TYPES).default('full-time'),
  salaryMin: z.number().int().positive().nullable().default(null),
  salaryMax: z.number().int().positive().nullable().default(null),
  currency: z.string().length(3).default('USD'),
  technologies: z.array(z.string().trim().min(1)).max(15).default([]),
  description: z.string().trim().min(20)
})

// Shared by every schema built on `jobFieldsSchema`
export function withValidSalaryRange<T extends z.ZodType<{ salaryMin: number | null, salaryMax: number | null }>> (schema: T) {
  return schema.refine(
    (job) => job.salaryMin === null || job.salaryMax === null || job.salaryMin <= job.salaryMax,
    { message: 'salaryMin must be less than or equal to salaryMax', path: ['salaryMin'] }
  )
}

// Body for creating a job (used by the seed today, and by POST /jobs later)
export const jobSchema = withValidSalaryRange(jobFieldsSchema)

export type JobInput = z.infer<typeof jobSchema>
