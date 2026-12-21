// Helpers shared by the source adapters to map raw postings onto the `jobs` columns. The level,
// workplace and technology rules are deliberately simple; #31 refines them.
import { createHash } from 'node:crypto'
import type { EmploymentType, Level, Workplace } from '../types.js'
import type { NormalizedJob } from './schema.js'

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“'
}

export function decodeEntities (text: string) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] === '#') {
      const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? entity
  })
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true })

// Undoes mojibake: UTF-8 text that was decoded as Latin-1 somewhere upstream, so "—" arrives as
// "â\u0080\u0094" ("â" plus two control characters) and "é" as "Ã©". Such a string only
// holds characters up to U+00FF, and its Latin-1 bytes are valid UTF-8. Real Latin-1 text with
// accents almost never is, so anything else is returned unchanged.
export function repairMojibake (text: string) {
  // ASCII only (nothing to repair), or characters Latin-1 cannot hold (already decoded right)
  if (!/[\u0080-ÿ]/.test(text) || /[^\u0000-ÿ]/.test(text)) return text

  try {
    return strictUtf8.decode(Buffer.from(text, 'latin1'))
  } catch {
    return text
  }
}

// Plain text with paragraphs separated by a blank line, which is how the web app renders
// `description`, used for search and as the fallback when a source sends no HTML (`description_html`)
export function htmlToText (html: string) {
  const text = html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|ul|ol|section|article|blockquote|table|tr)>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')

  // Entities are decoded after the tags are gone, so an escaped `&lt;b&gt;` stays as text
  return decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// From the title only, most specific first: "Senior Staff Engineer" is staff, "Staff Engineer,
// Tech Lead" is lead, "Software Engineer III" is senior
export function inferLevel (title: string): Level {
  if (/\b(intern(ship)?|co-?op)\b/i.test(title)) return 'intern'
  if (/\b(lead|head of|director|manager|vp|vice president|chief|cto)\b/i.test(title)) return 'lead'
  if (/\b(staff|principal|distinguished|fellow|architect)\b/i.test(title)) return 'staff'
  if (/\b(senior|sr)\b|\b(iii|iv|3|4)\s*$/i.test(title)) return 'senior'
  if (/\b(junior|jr|entry[- ]level|graduate|new grad|associate)\b|\b(i|1)\s*$/i.test(title)) return 'junior'
  return 'mid'
}

// `text` is whatever the source says about the contract: "Full-time", "Contract", a title...
export function inferEmploymentType (text: string): EmploymentType {
  if (/\b(intern(ship)?|co-?op)\b/i.test(text)) return 'internship'
  if (/\bpart[- ]?time\b/i.test(text)) return 'part-time'
  if (/\b(contract(or)?|freelance|temporary)\b/i.test(text)) return 'contract'
  return 'full-time'
}

export function inferWorkplace ({ remote, text = '' }: { remote: boolean, text?: string }): Workplace {
  if (remote) return 'remote'
  return /\bhybrid\b/i.test(text) ? 'hybrid' : 'onsite'
}

// Phrases that describe this role's schedule, not the company's ("we are a hybrid company" is not enough)
const HYBRID_ROLE = /\b(hybrid (role|position|schedule|work(ing)?|model|arrangement)|this role is hybrid|(\d|two|three|four) days (a|per|each) week (in|at) (the|our) (office|hq))\b/i

// An on-site job whose description says the role is hybrid. Remote is never inferred from the
// description: benefits sections mention "remote" for all sorts of reasons.
export function refineWorkplace (workplace: Workplace, description: string): Workplace {
  return workplace === 'onsite' && HYBRID_ROLE.test(description) ? 'hybrid' : workplace
}

// Sentences and labels that say this role is remote: "Workplace Type: Remote", "Location: Remote",
// "This position is fully remote", "100% remote". A bare "remote" is not enough (see above).
const REMOTE_ROLE = [
  /\b(?:workplace|work|job|position|location|work location|work arrangement|work model|work setting)(?: type)?\s*:\s*(?:100%\s*|fully\s+)?remote\b/i,
  /(?<!\bnot\s)(?<!\bnon-)(?:\bfully|\b100%)\s+remote\b/i,
  /\bthis (?:role|position|job|opportunity) is (?:fully |100% )?remote\b/i,
  /\bthis is an? (?:fully |100% )?remote (?:role|position|job|opportunity)\b/i
]

// For sources whose place cannot be trusted (Adzuna gives every copy of a remote job a city, #266)
export function statesRemoteRole (text: string) {
  return REMOTE_ROLE.some((pattern) => pattern.test(text))
}

interface Place {
  city?: string | null
  state?: string | null
  country?: string | null
  remote: boolean
}

// "Austin, TX", "Remote (US)", "Remote". Empty when the source gives nothing to go on,
// which fails validation: a job without a location cannot be filtered.
export function formatLocation ({ city, state, country, remote }: Place) {
  const place = [city, state].filter(Boolean).join(', ') || country || ''
  if (remote) return place ? `Remote (${place})` : 'Remote'
  return place
}

// Same slugs as the seed data: lowercase, dashes instead of spaces, no duplicates
export function normalizeTechnologies (tags: readonly string[]) {
  const slugs = tags.map((tag) => tag.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean)
  return [...new Set(slugs)].slice(0, 15)
}

// Salaries come as strings, floats or zero for "not published"
export function toWholeNumber (value: unknown) {
  const number = typeof value === 'string' ? Number(value.replace(/[,$\s]/g, '')) : value
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? Math.round(number) : null
}

// Changes whenever any stored field of the job changes. The schema always outputs keys in the
// same order, so equal jobs serialize to the same string. A job without a deadline hashes as it did
// before `closesAt` existed, so adding the field did not rewrite every stored job.
export function contentHash (job: NormalizedJob) {
  const { closesAt, ...rest } = job
  return createHash('sha256').update(JSON.stringify(closesAt === null ? rest : job)).digest('hex')
}

// Below this a "salary" is an hourly or monthly rate, which the `jobs` columns do not hold
const MIN_YEARLY_SALARY = 10_000
// Above these the numbers are a typo in the posting, not a salary
const MAX_YEARLY_SALARY = 2_000_000
const MAX_RANGE_RATIO = 4

const NO_SALARY = { salaryMin: null, salaryMax: null, currency: 'USD' }

// A yearly range in US dollars, or no salary at all: CodeHired lists US jobs, so a range in
// another currency belongs to another location of the same posting
export function usdYearlySalary (min: unknown, max: unknown, currency: string | null | undefined = 'USD') {
  if ((currency ?? 'USD').toUpperCase() !== 'USD') return NO_SALARY
  const yearly = (value: unknown) => {
    const number = toWholeNumber(value)
    return number !== null && number >= MIN_YEARLY_SALARY && number <= MAX_YEARLY_SALARY ? number : null
  }
  const salaryMin = yearly(min)
  const salaryMax = yearly(max)
  if (salaryMin !== null && salaryMax !== null && (salaryMin > salaryMax || salaryMax > salaryMin * MAX_RANGE_RATIO)) {
    return NO_SALARY
  }
  return { salaryMin, salaryMax, currency: 'USD' }
}
