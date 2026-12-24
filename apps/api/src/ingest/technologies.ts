// Tags jobs with the technologies their title and description mention, using the dictionary the
// web app also reads its labels from (packages/shared/technologies.json).
import dictionary from '@codehired/shared/technologies.json' with { type: 'json' }

interface DictionaryEntry {
  label: string
  // Regex sources; each one must match a whole term, see `TERM_START` and `TERM_END`
  match: string[]
  // For names that are also common words: "Go", "Rust", "Swift", "Spark"
  caseSensitive?: boolean
}

const ENTRIES = Object.entries(dictionary as Record<string, DictionaryEntry>)

export const TECHNOLOGY_SLUGS: ReadonlySet<string> = new Set(ENTRIES.map(([slug]) => slug))

const LABELS = new Map(ENTRIES.map(([slug, { label }]) => [slug, label]))
// 'postgresql' -> 'PostgreSQL', for text people read (emails)
export const technologyLabel = (slug: string) => LABELS.get(slug) ?? slug

// Word boundaries that also treat ".", "+" and "#" as part of a name: "Node.js", "C++", "C#",
// ".NET". `\b` would find "SQL" in "PostgreSQL" and "C" in "C++".
const TERM_START = '(?<![\\w.+#])'
const TERM_END = '(?![\\w+#])'

const PATTERNS = ENTRIES.map(([slug, { match, caseSensitive = false }]) => ({
  slug,
  regex: new RegExp(`${TERM_START}(?:${match.join('|')})${TERM_END}`, caseSensitive ? 'g' : 'gi')
}))

// A whole typed name against each entry's patterns, any case: "React.js" and "ReactJS" are React.
// Case rules only matter in running text, where "go" and "rust" are words; a typed skill is a name.
const WHOLE_NAMES = ENTRIES.map(([slug, { match }]) => ({ slug, regex: new RegExp(`^(?:${match.join('|')})$`, 'i') }))
const BY_NAME = new Map(ENTRIES.flatMap(([slug, { label }]) => [[slug, slug], [label.toLowerCase(), slug]]))

// The technology a typed skill names (its slug, label or an alias), or null when the dictionary has
// none. The web app's `findSkill` (apps/web/src/utils/profile.ts) does the same.
export function findTechnology (name: string): string | null {
  const wanted = name.trim()
  if (!wanted) return null
  return BY_NAME.get(wanted.toLowerCase()) ?? WHOLE_NAMES.find(({ regex }) => regex.test(wanted))?.slug ?? null
}

// Every technology the text mentions, the earliest mention first
export function tagTechnologies (text: string): string[] {
  const found: Array<{ slug: string, index: number }> = []
  for (const { slug, regex } of PATTERNS) {
    regex.lastIndex = 0
    const match = regex.exec(text)
    if (match) found.push({ slug, index: match.index })
  }
  return found.sort((a, b) => a.index - b.index).map(({ slug }) => slug)
}

// Every mention of a technology, in order: where it starts and ends, and its slug. Of two that
// overlap the longer one counts ("React Native", not React in it)
export function technologyMentions (text: string): Array<{ start: number, end: number, slug: string }> {
  const found = PATTERNS.flatMap(({ slug, regex }) => {
    regex.lastIndex = 0
    return [...text.matchAll(regex)].map((match) => ({ start: match.index, end: match.index + match[0].length, slug }))
  }).sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: typeof found = []
  for (const mention of found) {
    if (kept.length === 0 || mention.start >= kept[kept.length - 1].end) kept.push(mention)
  }
  return kept
}

// Where every mention of a technology starts and ends (every mention, not only the first)
export function technologySpans (text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const { regex } of PATTERNS) {
    regex.lastIndex = 0
    for (const match of text.matchAll(regex)) spans.push([match.index, match.index + match[0].length])
  }
  return spans
}
