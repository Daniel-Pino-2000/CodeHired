import { z } from 'zod'
import { ALERT_FREQUENCIES } from '../types.js'
import { jobFiltersSchema } from './job.js'

// The GET /jobs filters an alert can hold: everything but the order and the page
export const ALERT_FILTER_KEYS = [
  'text', 'technology', 'level', 'workplace', 'employmentType', 'postedWithin', 'state',
  'minSalary', 'hasSalary', 'source', 'company'
] as const

export const MAX_SAVED_SEARCHES = 10

// The filters as the search page's URL holds them, stored in a fixed key order so the same search
// saved twice is the same row. Blank values are dropped; the rest must be valid GET /jobs filters.
const filters = z.record(z.string(), z.unknown())
  .transform((raw) => Object.fromEntries(
    ALERT_FILTER_KEYS.flatMap((key) => {
      const value = raw[key]
      if (value === undefined || value === null) return []
      const text = String(value).trim()
      return text ? [[key, text]] : []
    })
  ) as Record<string, string>)
  .refine((picked) => Object.keys(picked).length > 0, 'Pick at least one filter to get alerts for')
  .superRefine((picked, context) => {
    const result = jobFiltersSchema.safeParse(picked)
    if (!result.success) {
      for (const issue of result.error.issues) {
        context.addIssue({ code: 'custom', message: `${String(issue.path[0])}: ${issue.message}` })
      }
    }
  })

// POST /me/saved-searches
export const savedSearchSchema = z.object({
  filters,
  frequency: z.enum(ALERT_FREQUENCIES).default('daily')
})

export type SavedSearchInput = z.infer<typeof savedSearchSchema>
