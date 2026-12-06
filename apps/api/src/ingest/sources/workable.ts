// Company boards hosted on Workable. Public account endpoint, no key: Workable's help center gives it
// to customers for building their own careers page from their published jobs
// (https://help.workable.com/hc/en-us/articles/115012771647). One request per board returns every
// published job with its description.
// Workable rate limits this endpoint hard (a burst of about 40 requests blocked our address for
// longer than 10 minutes), so boards are read one at a time, spaced out, and once Workable answers
// 429 after a retry, the run asks for no more of its boards.
import { companiesOn, type Company } from '../companies.js'
import { formatUsLocation, isTechRole, isUsCountry, parseUsLocation, type UsPlace } from '../filters.js'
import { createHttpClient, createLimiter, HttpError, type HttpClient } from '../http.js'
import { htmlToText, inferEmploymentType, inferLevel, inferWorkplace, usdYearlySalary } from '../normalize.js'
import { SOURCE_PRIORITY } from '../dedupe.js'
import type { NormalizedJobInput } from '../schema.js'
import { boardPath, createBoardSource, expectArray, type BoardPosting, type BoardSourceOptions } from './board.js'

interface WorkableLocation {
  country?: string | null
  // ISO code: "US"
  countryCode?: string | null
  city?: string | null
  // A state's name: "California"
  region?: string | null
  hidden?: boolean | null
}

// The fields CodeHired reads from GET /api/v1/widget/accounts/{subdomain}?details=true
export interface WorkablePosting {
  title: string
  // The job's id on Workable, unique across accounts
  shortcode: string
  // "Full-time", "Part-time", "Contract", "Temporary", "Other"
  employment_type?: string | null
  // Remote
  telecommuting?: boolean | null
  department?: string | null
  // "Engineering", "Information Technology"
  function?: string | null
  // The posting's page: apply.workable.com/j/{shortcode}
  url?: string | null
  // A date: "2026-05-29"
  published_on?: string | null
  created_at?: string | null
  // The main location, the same as the first of `locations`
  country?: string | null
  city?: string | null
  state?: string | null
  locations?: WorkableLocation[] | null
  // HTML, only with details=true
  description?: string | null
}

interface WorkableAccount {
  name?: string | null
  jobs?: unknown
}

// The least time between two board requests (docs/data-sources.md)
export const WORKABLE_MIN_INTERVAL_MS = 5_000

export const workableBoardUrl = (company: Company) =>
  `https://apply.workable.com/api/v1/widget/accounts/${boardPath(company)}?details=true`

// Hidden locations count: a "US Remote" posting may hide its only (US) location from its page
function workablePlaces (posting: WorkablePosting): WorkableLocation[] {
  const listed = posting.locations ?? []
  if (listed.length > 0) return listed
  return [{ country: posting.country, city: posting.city, region: posting.state }]
}

const isUsLocation = (location: WorkableLocation) =>
  isUsCountry(location.countryCode) || isUsCountry(location.country)

// The first US location; postings often list several countries
function workablePlace (posting: WorkablePosting): UsPlace | null {
  const location = workablePlaces(posting).find(isUsLocation)
  if (!location) return null
  const remote = posting.telecommuting === true
  const city = location.city?.trim()
  const region = location.region?.trim()
  const text = city && region ? `${city}, ${region}` : region || city
  const place = parseUsLocation(text, { assumeUs: true })
  // The country says US, so a city or state it cannot read is still in the US
  return place ? { ...place, remote } : { city: null, state: null, country: 'US', remote }
}

// A job open in several places is listed once per place, each copy with one location: one posting
// with every location, in the order listed
function mergeRepeats (postings: WorkablePosting[]) {
  const byShortcode = new Map<string, WorkablePosting>()
  for (const posting of postings) {
    const first = byShortcode.get(posting.shortcode)
    if (!first) {
      byShortcode.set(posting.shortcode, { ...posting, locations: workablePlaces(posting) })
    } else {
      first.locations = [...(first.locations ?? []), ...workablePlaces(posting)]
    }
  }
  return [...byShortcode.values()]
}

function keep (posting: WorkablePosting) {
  return isTechRole({ title: posting.title, departments: [posting.department, posting.function] }) &&
    workablePlace(posting) !== null
}

// "2026-05-29" is a date without a time: midnight UTC
function postedAt (posting: WorkablePosting) {
  const date = posting.published_on ?? posting.created_at
  if (!date) return null
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00Z` : date
}

export function normalizeWorkablePosting ({ company, posting }: BoardPosting<WorkablePosting>): NormalizedJobInput {
  const place = workablePlace(posting)
  if (!place) throw new Error('not a US location')

  const html = posting.description?.trim() || null
  const remote = place.remote

  return {
    sourceId: `${company.token}:${posting.shortcode}`,
    sourceUrl: posting.url ?? `https://apply.workable.com/${boardPath(company)}/j/${encodeURIComponent(posting.shortcode)}/`,
    publisher: null,
    title: posting.title.trim(),
    company: company.name,
    location: formatUsLocation(place),
    city: place.city,
    state: place.state,
    country: place.country,
    remote,
    workplace: inferWorkplace({ remote }),
    level: inferLevel(posting.title),
    employmentType: inferEmploymentType(`${posting.employment_type ?? ''} ${posting.title}`),
    // The endpoint does not publish pay as a field
    ...usdYearlySalary(null, null),
    technologies: [],
    description: html ? htmlToText(html) : '',
    descriptionHtml: html,
    postedAt: postedAt(posting)
  }
}

export function createWorkableSource ({
  companies = companiesOn('workable'),
  // One board at a time, spaced out; a 429 is retried once, 30 seconds later
  http = createHttpClient({ concurrency: 1, minIntervalMs: WORKABLE_MIN_INTERVAL_MS, retries: 1, baseDelayMs: 30_000 })
}: BoardSourceOptions = {}) {
  // Boards are requested up front (createBoardSource); this queue decides, when a board's turn
  // comes, whether Workable is still answering
  const queue = createLimiter(1)
  let rateLimited = false

  async function fetchBoard (client: HttpClient, company: Company) {
    const body = await queue(async () => {
      if (rateLimited) throw new Error('not requested: Workable rate limited this run')
      try {
        return await client.getJson<WorkableAccount>(workableBoardUrl(company))
      } catch (error) {
        if (error instanceof HttpError && error.status === 429) rateLimited = true
        throw error
      }
    })
    return mergeRepeats(expectArray<WorkablePosting>(body?.jobs, 'jobs'))
  }

  return createBoardSource<WorkablePosting>({
    id: 'workable',
    name: 'Company boards on Workable',
    attribution: {
      label: 'Workable',
      url: 'https://www.workable.com',
      termsUrl: 'https://help.workable.com/hc/en-us/articles/115012771647'
    },
    priority: SOURCE_PRIORITY.companyAts,
    companies,
    http,
    fetchBoard,
    keep,
    normalize: normalizeWorkablePosting
  })
}
