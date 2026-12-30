import type { ReviewedResume } from '@codehired/shared/api'
import type { ResumeChanges, Tailoring, TailorSource, TailorSuggestion } from '../services/agent.ts'

// What "Tailor my application" (#135) needs to build the full rewritten resume (resumeDraft.ts)
// and the cover letter's download: the file's lines as the agent numbered them, checks that the
// stored resume is the one the result was written from, and the contact lines. No model call.

// The agent's numbering (apps/agent/codehired_agent/claims.py, resume_sources): Python's
// splitlines(), markers such as <<<RESUME>>> taken out, whitespace collapsed, and the non-empty
// lines numbered L1, L2... up to 120. Kept in step by hand; `matchesSources` catches a mismatch.
// eslint-disable-next-line no-control-regex -- Python counts these separators as line breaks
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u
const MARKER = /<<<\s*\/?\s*[A-Z_]+\s*>>>/g
const MAX_LINES = 120
const MAX_LINE_CHARS = 500

export interface ResumeLine {
  // `L3`, or null for a blank line or one past the agent's limit
  id: string | null
  text: string
}

export function resumeLines (resumeText: string): ResumeLine[] {
  let count = 0
  return resumeText.split(LINE_BREAK).map((raw) => {
    const text = raw.replace(MARKER, ' ').split(/\s+/).filter(Boolean).join(' ')
    if (!text || count >= MAX_LINES) return { id: null, text }
    count += 1
    return { id: `L${count}`, text }
  })
}

// The agent shows lines with emails, links and phone numbers replaced (claims.py, redact), and
// cut to 500 characters: a line matches when it reads the same around those
const REDACTED = /\\\[(?:email|link|phone)\\\]/g
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function sameLine (line: string, source: string) {
  const pattern = escape(source).replace(REDACTED, '.+?')
  return new RegExp(`^${pattern}${source.length < MAX_LINE_CHARS ? '$' : ''}`, 'su').test(line)
}

// The agent's join_lines (claims.py): with a space, but none inside a word split at its hyphen,
// "co-" and "developed" (#394). A dash, a year or "front-" before "and back-end" keeps its space
const SPLIT_WORD = /(?:\p{L}|(?<!\d)\d{1,3})[-\u2010\u2011]$/u
const REST_OF_WORD = /^(?!(?:and|or|nor|to|but|through|versus|vs|und|oder|bis|y|o|e|et|ou)(?![\p{L}\p{N}_-]))\p{L}/iu
const joinLines = (texts: string[]) => texts.reduce((joined, text) =>
  SPLIT_WORD.test(joined) && REST_OF_WORD.test(text) ? joined + text : `${joined} ${text}`)

// False when the stored resume isn't the one the result was written from (replaced since)
export function matchesSources (lines: ResumeLine[], sources: TailorSource[]) {
  const byId = new Map(lines.filter((line) => line.id).map((line) => [line.id, line.text]))
  return sources
    .filter((source) => source.kind === 'resume')
    .every((source) => {
      const parts = (source.lines?.length ? source.lines : [source.id]).map((id) => byId.get(id))
      if (!parts.every((part) => part !== undefined)) return false
      // A result from before #394 has a space there
      return sameLine(joinLines(parts), source.text) || sameLine(parts.join(' '), source.text)
    })
}

// The lines with each wrapped bullet that a change replaces or follows as one line (#318): the
// change is a new wording of all of it, and a new line goes after its end
export function joinWrapped (lines: ResumeLine[], { sources, suggestions }: Pick<ResumeChanges, 'sources' | 'suggestions'>) {
  const changed = new Set(suggestions.map((s) => s.replaces || s.after))
  const wrapped = new Map(sources.flatMap((s) => (s.lines && s.lines.length > 1 && changed.has(s.id) ? [[s.id, s.lines] as const] : [])))
  const rest = new Set([...wrapped.values()].flatMap((ids) => ids.slice(1)))
  const byId = new Map(lines.map((line) => [line.id, line.text]))
  return lines
    .filter((line) => line.id === null || !rest.has(line.id))
    .map((line) => {
      const ids = line.id === null ? undefined : wrapped.get(line.id)
      return ids ? { ...line, text: joinLines(ids.map((id) => byId.get(id) ?? '')) } : line
    })
}

// The lines and answers a result cites, by id
export const sourceMap = (result: Pick<ResumeChanges, 'sources'>) => new Map(result.sources.map((source) => [source.id, source]))

// The letter's closing with the candidate's name on the next line, or as it is with no name (#346)
export const signedClosing = (closing: string, name: string) => [closing, name].map((part) => part.trim()).filter(Boolean).join('\n')

// The cover letter as paragraphs; a closing such as "Sincerely,\nAda" keeps its line breaks
export function letterParagraphs (result: Pick<Tailoring, 'greeting' | 'cover_letter' | 'closing'>): string[] {
  return [result.greeting, ...result.cover_letter.map((p) => p.text), result.closing]
    .map((text) => text.trim())
    .filter(Boolean)
}

// --- From the structured resume the user reviewed ------------------------------------------------

// False when the reviewed resume isn't the one the result was written from (reviewed again since),
// or the place of a change is gone: the line it replaces, or the line or header a new line follows
export function matchesReviewed (reviewed: ReviewedResume, result: Pick<ResumeChanges, 'resume_reviewed_at' | 'suggestions'>) {
  if (reviewed.reviewedAt !== result.resume_reviewed_at) return false
  const { resume } = reviewed
  const ids = new Set([
    ...resume.summary,
    ...resume.experience.flatMap((role) => role.bullets),
    ...resume.education.flatMap((entry) => entry.details),
    ...resume.sections.flatMap((section) => section.items)
  ].map((item) => item.id))
  const headers = new Set([...resume.experience, ...resume.education, ...resume.sections].map((part) => part.id))
  return result.suggestions.every((suggestion) => placed(suggestion, ids, headers))
}

function placed (suggestion: TailorSuggestion, ids: Set<string>, headers: Set<string>) {
  if (suggestion.kind === 'skills') return true
  if (suggestion.kind === 'add') return ids.has(suggestion.after) || headers.has(suggestion.after)
  return ids.has(suggestion.replaces)
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/
const LINK = /\bhttps?:\/\/|\bwww\.|\b(?:linkedin|github)\.com\b|\b[\w-]+\.(?:com|io|dev|org|net|me|co|app)\/\S/i
// The agent's phone numbers (claims.py, #343), which says what each pattern is for. In step by hand
const PHONE_GAP = '\\)?(?:[ .]| ?[-‐‑‒–—−] ?)?\\(?'
const US_PHONE = new RegExp(`(?<!\\d)(?<!\\d\\.)(?:(?<![\\w.])\\+?\\(?\\d{1,3}${PHONE_GAP})?` +
  `\\(?\\d{3}(?:\\)?/|${PHONE_GAP})\\d{3}${PHONE_GAP}\\d{4}(?!\\d)`)
const PLUS_PHONE = new RegExp(`(?<!\\+)\\+(?!\\(?1)\\(?\\d(?:${PHONE_GAP}\\d){6,14}(?!\\d)`)
const EXTENSION = '(?:[\\s,;]{0,3}\\(?(?:ext(?:ension|n)?[\\s.:]{0,3}|x\\s?)\\d{1,6}(?!\\w)\\)?)?'
const PHONE = new RegExp('(?<![\\w.])(\\+?\\(?\\d{1,4}\\)?(?:[ .-]?\\(?\\d{2,4}\\)?){2,4})' + EXTENSION + '(?!\\w|\\.\\d)', 'gi')
// Two years are eight digits, as many phone numbers are, so they are years only when nothing says
// phone (#340). In step with claims.py (_is_years), which says what each pattern is for
const YEAR_RANGE = /^\(?(?:19|20)\d\d-(?:(?:19|20)\d\d|(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\)?$/
const TWO_YEARS = /^(?:19[4-9]|20[0-3])\d (?:19[4-9]|20[0-3])\d$/
const PHONE_WORD = '(?:t[eé]l(?:[eé](?:ph|f)on\\w*)?|(?:tele)?phones?|ph|fax|(?<!t-)mobile?|mob|m[oó]vil|' +
  'cel(?:l|ular|lular|lphone)?|handy|whatsapp|viber|telegram|call|contact)'
const PHONE_LETTER = '(?<!\\.)[tpmchwo]'
const PHONE_NUMBER = `${PHONE_WORD}\\W*(?:no|nr|num|number)`
const PHONE_PLACE = '(?:office|home|work|direct|main)'
const PHONE_LABEL = new RegExp(`\\b(?:${PHONE_WORD}|${PHONE_NUMBER}|${PHONE_LETTER}|${PHONE_PLACE}\\s*:)[\\W_]*$`, 'i')
const COLON_LABEL = new RegExp(`\\b(?:(?:${PHONE_WORD}|${PHONE_LETTER}|${PHONE_PLACE})\\s*:|(?:${PHONE_NUMBER}|t[eé]l|ph|mob|cel)\\s*[:.]?)\\s*$`, 'i')
const LABEL_AFTER = new RegExp(`^(?:\\s*\\(\\s*(?:${PHONE_WORD}|${PHONE_LETTER})\\W*\\)|\\W*${PHONE_WORD}\\s*(?:$|[|,;·•)])|\\W*(?:ext|extension|x)\\W*\\d)`, 'i')
const NUMBER_BEFORE = /(?:[\d+][\s.:/)\-–—]*|[([]\s*)$/
const NUMBER_AFTER = /^(?:(?!\.+\s)[\s./\-–—]*[\d+]|\s*[)\]])/
const DECIMALS = /^\d{1,2}\.\d\d(?: \d{1,2}\.\d\d)+$/
const SEPARATORS = /^[\s|·•,;/–—-]+/

function isYears (text: string, before: string, after: string) {
  if (YEAR_RANGE.test(text)) return !COLON_LABEL.test(before)
  return TWO_YEARS.test(text) && text.slice(0, 4) < text.slice(5) &&
    !PHONE_LABEL.test(before) && !NUMBER_BEFORE.test(before) &&
    !LABEL_AFTER.test(after) && !NUMBER_AFTER.test(after)
}

function hasPhone (line: string) {
  if (US_PHONE.test(line) || PLUS_PHONE.test(line)) return true
  return [...line.matchAll(PHONE)].some(({ 1: text = '', index }) =>
    text.replace(/\D/g, '').length >= 7 &&
    !DECIMALS.test(text) &&
    !isYears(text, line.slice(Math.max(index - 60, 0), index), line.slice(index + text.length).slice(0, 60)))
}

// Where the name ends on a line that says more: a separator, a dash between spaces, or the first
// contact detail
const AFTER_NAME = /\s*[|·•;/(]|\s+[-–—]\s|\s+(?=\S*@|https?:|www\.|[\w-]+(?:\.[\w-]+)+\/|[+\d])/iu
// "Austin, TX": a place reads like a name with its credentials ("Ada Lovelace, PhD")
const PLACE = /,\s*[A-Z]{2}(?![\p{L}.])/u
const NAME_WORD = /^\p{Lu}[\p{L}\p{M}]*(?:['’.-][\p{L}\p{M}]+)*\.?$/u
const NAME_PARTICLE = /^(?:al|af|bin|bint|da|das|de|del|della|den|der|di|do|dos|du|el|ibn|la|las|le|los|ten|ter|van|von|y|zu)$/
// Capitalised like a name, and none: a document's or a section's title, a job, a field of work, a
// school or a company. Words that are surnames too (Cook, Baker, Page) are left out
const NOT_A_NAME = new RegExp('(?<![\\p{L}])(?:' + [
  'r[eé]sum[eé]s?', 'curriculum', 'curr[ií]culo', 'vitae', 'cv', 'cover', 'letter', 'confidential', 'summary', 'profile', 'objective',
  'about', 'contact', 'details', 'personal', 'professional', 'experience', 'employment', 'education', 'skills?', 'projects?', 'references',
  'engineer\\w*', 'develop\\w*', 'program\\w*', 'architects?', 'scientists?', 'analy\\w+', 'manage\\w*', 'design\\w*', 'consult\\w*', 'admin\\w*',
  'specialists?', 'technicians?', 'technical', 'interns?', 'internship', 'directors?', 'officers?', 'president', 'founder', 'co-founder',
  'students?', 'graduate', 'assistant', 'associate', 'coordinator', 'testers?', 'owner', 'leader', 'lead', 'master', 'freelanc\\w+', 'ingenier\\w+', 'desarrollador\\w*',
  'software', 'hardware', 'data', 'database', 'full', 'stack', 'full-?stack', 'front-?end', 'back-?end', 'web', 'cloud', 'machine', 'learning', 'artificial',
  'intelligence', 'computer', 'science', 'security', 'mobile', 'product', 'marketing', 'sales', 'business', 'information', 'technology', 'technologies',
  'systems?', 'network\\w*', 'solutions', 'services', 'quality', 'assurance', 'support', 'operations', 'devops', 'sre', 'qa', 'ux', 'ui', 'it', 'react', 'java', 'python',
  'university', 'college', 'school', 'institute', 'academy', 'bootcamp', 'inc', 'llc', 'ltd', 'corp', 'corporation', 'company', 'group', 'team',
  'remote', 'united', 'states', 'new york', 'san francisco', 'san jose', 'san diego', 'los angeles'
].join('|') + ')(?![\\p{L}])', 'iu')

// The name a file's first line gives, or '' when it isn't clearly one: two to five capitalised
// words, before any contact details or credentials. Nothing says which line is the name in a resume
// that wasn't reviewed, and a letter with no name is better than one signed "Backend Engineer"
export function nameInLine (text: string): string {
  const start = text.trim().split(AFTER_NAME)[0] ?? ''
  if (PLACE.test(start)) return ''
  const name = (start.split(',')[0] ?? '').trim()
  const words = name.split(/\s+/)
  if (words.length < 2 || words.length > 5 || NOT_A_NAME.test(name)) return ''
  const capitalised = words.filter((word) => NAME_WORD.test(word))
  if (capitalised.length < 2 || !words.every((word) => NAME_WORD.test(word) || NAME_PARTICLE.test(word))) return ''
  return words.join(' ')
}

// The structured resume keeps no contact details (the agent never reads them): the lines of the
// file's top that hold an email address, a link or a phone number, with the name taken off the front
export function contactLines (resumeText: string, name: string): string[] {
  const top = resumeLines(resumeText).filter((line) => line.id).slice(0, 10)
  return top
    .filter((line) => EMAIL.test(line.text) || LINK.test(line.text) || hasPhone(line.text))
    .map((line) => (name && line.text.toLowerCase().startsWith(name.toLowerCase())
      ? line.text.slice(name.length).replace(SEPARATORS, '')
      : line.text))
    .filter(Boolean)
}
