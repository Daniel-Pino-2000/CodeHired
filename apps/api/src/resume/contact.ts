import { US_STATES } from '../ingest/filters.js'

// The contact lines at the top of a resume: a few, up to its first section
const MAX_CONTACT_LINES = 10
const SECTION = /^(?:(?:professional|work|relevant|technical|career|core|executive)\s+)*(?:summary|profile|objective|about|experience|employment|history|education|skills|projects|certifications)\b/i

// "Austin, TX" or "Austin, Texas": a city at the start of its line or after a separator, so that
// "12 Main St, Austin, TX 78701" gives the city alone
const PLACE = new RegExp(
  `(?:^|[|,;•·●–—-])\\s*(\\p{Lu}[\\p{L}.' ]{1,30}?),\\s*(${[...Object.keys(US_STATES), ...Object.values(US_STATES)].join('|')})\\b`,
  'gu'
)

// Where a resume's contact lines say the user lives (#358): offered for an empty profile location,
// and saved only if they accept it. Null for none, or for more than one place.
export function contactLocation (text: string, name = ''): string | null {
  const found = new Set<string>()
  for (const line of text.split('\n').slice(0, MAX_CONTACT_LINES)) {
    if (SECTION.test(line)) break
    // "Ana Smith Austin, TX": the name can share the line
    const rest = name && line.startsWith(name) ? line.slice(name.length).trim() : line
    for (const [, city, state] of rest.matchAll(PLACE)) found.add(`${city.trim()}, ${state}`)
  }
  return found.size === 1 ? [...found][0] : null
}
