// Tags jobs with the technologies their title and description mention, using the dictionary the
// web app also reads its labels from (packages/shared/technologies.json).
import { createHash } from 'node:crypto'
import dictionary from '@codehired/shared/technologies.json' with { type: 'json' }

interface DictionaryEntry {
  label: string
  // Regex sources; each one must match a whole term, see `TERM_START` and `TERM_END`
  match: string[]
  // For names that are also common words: "Go", "Rust", "Swift", "Spark"
  caseSensitive?: boolean
  // Frameworks and libraries: what they are written in. Knowing that is not knowing them (#357)
  builtOn?: string[]
}

const ENTRIES = Object.entries(dictionary as Record<string, DictionaryEntry>)

// The most tags a job has
export const MAX_TECHNOLOGIES = 15

export const TECHNOLOGY_SLUGS: ReadonlySet<string> = new Set(ENTRIES.map(([slug]) => slug))

const LABELS = new Map(ENTRIES.map(([slug, { label }]) => [slug, label]))
// 'postgresql' -> 'PostgreSQL', for text people read (emails)
export const technologyLabel = (slug: string) => LABELS.get(slug) ?? slug

// Word boundaries that also treat ".", "+" and "#" as part of a name: "Node.js", "C++", "C#",
// ".NET". `\b` would find "SQL" in "PostgreSQL" and "C" in "C++".
// A name that starts with a dot can also follow "C#" or "VB" directly: "C#.NET" is C#, then .NET, so
// both are found and neither overlaps the other (#380).
const TERM_START = '(?:(?<![\\w.+#])|(?<=(?<![\\w.+#@])(?:C#|VB))(?=\\.))'
const TERM_END = '(?![\\w+#])'

const PATTERNS = ENTRIES.map(([slug, { match, caseSensitive = false }]) => ({
  slug,
  regex: new RegExp(`${TERM_START}(?:${match.join('|')})${TERM_END}`, caseSensitive ? 'g' : 'gi')
}))

// Changes with anything that can change a job's tags, so stored jobs are tagged again (reread.ts, #359)
export const TAGGING_RULES = createHash('sha256')
  .update(JSON.stringify(PATTERNS.map(({ slug, regex }) => [slug, regex.source, regex.flags])))
  .digest('hex')

const NONE: ReadonlySet<string> = new Set()
const BUILT_ON = new Map(ENTRIES.flatMap(([slug, { builtOn }]) => builtOn ? [[slug, new Set(builtOn) as ReadonlySet<string>]] : []))
// What a framework or library is built on ("spring": Java and Kotlin); empty for anything else
export const builtOn = (slug: string): ReadonlySet<string> => BUILT_ON.get(slug) ?? NONE

const FRAMEWORK_NAMES = new Map(ENTRIES.filter(([, entry]) => entry.builtOn).map(([slug, { label, match }]) => {
  // "Spring" and "Express", which the dictionary leaves alone
  const byLabel = tagTechnologies(label).includes(slug) ? [] : [label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')]
  // "Spring 2027" is a season
  return [slug, new RegExp(`${TERM_START}(?:${[...match, ...byLabel].join('|')})${TERM_END}(?!\\s+20\\d\\d)`, 'gi')]
}))

// The frameworks the text names in any case or by their label alone: "Java Spring",
// "Ruby on rails". Only for a line known to be about skills: elsewhere "spring" is a season and
// "express" a verb, so jobs are not tagged by these (#357)
export const frameworkNames = (text: string): string[] =>
  [...FRAMEWORK_NAMES].filter(([, regex]) => text.search(regex) !== -1).map(([slug]) => slug)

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
// overlap the longer one counts ("React Native", not React in it). `also`: frameworks to find by any
// name (`frameworkNames`)
export function technologyMentions (text: string, also: Iterable<string> = []): Array<{ start: number, end: number, slug: string }> {
  const named = [...also].map((slug) => ({ slug, regex: FRAMEWORK_NAMES.get(slug)! }))
  const found = [...PATTERNS, ...named].flatMap(({ slug, regex }) => {
    regex.lastIndex = 0
    return [...text.matchAll(regex)].map((match) => ({ start: match.index, end: match.index + match[0].length, slug }))
  }).sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: typeof found = []
  for (const mention of found) {
    if (kept.length === 0 || mention.start >= kept[kept.length - 1].end) kept.push(mention)
  }
  return kept
}
