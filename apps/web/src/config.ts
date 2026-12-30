import type { EmploymentType, JobSort, Level, PostedWithin, WorkAuthorization, Workplace } from '@codehired/shared/api'
import technologies from '@codehired/shared/technologies.json'
import usStates from '@codehired/shared/us-states.json'

// Same origin by default (Vite's proxy in development), so the session cookie just works
export const API_URL = import.meta.env.VITE_API_URL ?? '/api'

// The agent service (apps/agent), for the "Am I a good fit?" check and the assistant. In development
// Vite forwards `/agent/*` to it on port 8000 (`pnpm dev:agent`); on Vercel it is hosted under this
// origin (#127), and vite.config.ts sets VITE_AGENT_URL to ''. Elsewhere both stay hidden unless
// VITE_AGENT_URL names its origin (the session cookie only reaches it on the same origin).
export const AGENT_URL: string | null = import.meta.env.VITE_AGENT_URL ?? (import.meta.env.DEV ? '' : null)

export const PAGE_SIZE = 10

// The README's recorded agent conversations, for when the hosted demo is out of today's budget
export const AGENT_TRANSCRIPT_URL = 'https://github.com/Daniel-Pino-2000/CodeHired#ai-job-search-agent'

// One choice of a <select>: the value the API takes and how it reads
export interface Option<T extends string = string> {
  value: T
  label: string
}

// The options for a union type, in the labels' order. Typing the labels as `Record<T, string>`
// makes a value the API adds (and this list misses) a compile error.
export const optionsOf = <T extends string>(labels: Record<T, string>): Option<T>[] =>
  (Object.keys(labels) as T[]).map((value) => ({ value, label: labels[value] }))

// Display names for technology slugs stored in the API. The API tags jobs with the same
// dictionary, so every slug it stores has a label here.
export const TECHNOLOGY_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(technologies).map(([slug, { label }]) => [slug, label])
)

// Each technology's other names as a typed skill ("React.js", "Golang"): its whole-term patterns,
// any case. Case rules only matter in running text, where "go" is a word.
export const TECHNOLOGY_ALIASES: Record<string, RegExp> = Object.fromEntries(
  Object.entries(technologies).map(([slug, { match }]) => [slug, new RegExp(`^(?:${match.join('|')})$`, 'i')])
)

// GET /jobs takes at most this many technologies (MAX_TECHNOLOGY_FILTER in the API)
export const MAX_TECHNOLOGY_FILTER = 20

// Popular technologies, linked from the home page
export const TECHNOLOGIES: Option[] = [
  'javascript', 'typescript', 'react', 'next.js', 'vue', 'node', 'python', 'java',
  'go', 'php', 'react-native', 'sql', 'postgresql', 'docker', 'kubernetes', 'aws'
].map((value) => ({ value, label: TECHNOLOGY_LABELS[value] ?? value }))

export const LEVELS = optionsOf<Level>({
  intern: 'Intern',
  junior: 'Junior',
  mid: 'Mid-level',
  senior: 'Senior',
  staff: 'Staff',
  lead: 'Lead'
})

// Several values picked together with one checkbox in a MultiSelect, which also reads as its label
export interface OptionGroup<T extends string = string> {
  label: string
  values: T[]
}

// Internships are intern level (the API keeps level and contract in step), so "Entry level" lists
// internships and junior roles together (#108)
export const LEVEL_GROUPS: OptionGroup<Level>[] = [
  { label: 'Entry level', values: ['intern', 'junior'] }
]

export const WORKPLACES = optionsOf<Workplace>({
  remote: 'Remote',
  hybrid: 'Hybrid',
  onsite: 'On-site'
})

// What the profile may say about working in the US (#358). Not answering is the form's default
export const WORK_AUTHORIZATIONS = optionsOf<WorkAuthorization>({
  us_citizen: 'US citizen',
  permanent_resident: 'Permanent resident (Green Card)',
  other_authorization: 'Other authorization to work, no sponsorship needed',
  needs_sponsorship: 'I need visa sponsorship, now or later'
})

export const EMPLOYMENT_TYPES = optionsOf<EmploymentType>({
  'full-time': 'Full-time',
  'part-time': 'Part-time',
  contract: 'Contract',
  internship: 'Internship'
})

// Search filters kept in the URL: the main row, then the ones behind "More filters" on small screens
export const MAIN_FILTER_KEYS = ['text', 'technology', 'level', 'workplace'] as const
export const MORE_FILTER_KEYS = ['postedWithin', 'state', 'employmentType', 'minSalary', 'source', 'hasSalary'] as const

export type FilterKey = (typeof MAIN_FILTER_KEYS)[number] | (typeof MORE_FILTER_KEYS)[number]
// The search page's filters, as the URL holds them: '' when not set
export type SearchFilterValues = Record<FilterKey, string>
// Filters that hold several values, comma-separated in the URL (`?technology=react,node`,
// `?level=intern,junior`): jobs with any of them. Each value gets its own chip (see utils/filterList.ts)
export const LIST_FILTER_KEYS: readonly FilterKey[] = ['technology', 'level', 'workplace', 'employmentType']

// GET /jobs `postedWithin`
export const POSTED_WITHIN = optionsOf<PostedWithin>({
  '24h': 'Last 24 hours',
  '3d': 'Last 3 days',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days'
})

// GET /jobs `minSalary`, yearly USD
export const MIN_SALARIES: Option[] = [50000, 75000, 100000, 125000, 150000, 200000].map((value) => ({
  value: String(value),
  label: `$${value / 1000}k+`
}))

// GET /jobs `sort`. With a text search, results are ranked by relevance first
export const RELEVANCE_SORT: Option<JobSort> = { value: 'relevance', label: 'Best match' }
export const SORTS: Option<JobSort>[] = optionsOf<Exclude<JobSort, 'relevance'>>({
  newest: 'Newest',
  salary_desc: 'Highest salary'
})

// GET /jobs `state`: the same list the API validates against, by name
export const US_STATES: Option[] = Object.entries(usStates)
  .map(([value, label]) => ({ value, label }))
  .toSorted((a, b) => a.label.localeCompare(b.label))
