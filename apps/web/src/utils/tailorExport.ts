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

// False when the stored resume isn't the one the result was written from (replaced since)
export function matchesSources (lines: ResumeLine[], sources: TailorSource[]) {
  const byId = new Map(lines.filter((line) => line.id).map((line) => [line.id, line.text]))
  return sources
    .filter((source) => source.kind === 'resume')
    .every((source) => {
      const parts = (source.lines?.length ? source.lines : [source.id]).map((id) => byId.get(id))
      return !parts.includes(undefined) && sameLine(parts.join(' '), source.text)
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
      return ids ? { ...line, text: ids.map((id) => byId.get(id) ?? '').join(' ') } : line
    })
}

// The lines and answers a result cites, by id
export const sourceMap = (result: Pick<ResumeChanges, 'sources'>) => new Map(result.sources.map((source) => [source.id, source]))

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
const PHONE = /\+?\(?\d[\d ().-]{5,}\d/
const YEARS = /^\s*(?:19|20)\d\d\s*[-–/]\s*(?:19|20)\d\d\s*$/
const SEPARATORS = /^[\s|·•,;/–—-]+/

function hasPhone (line: string) {
  const match = PHONE.exec(line)
  return match !== null && match[0].replace(/\D/g, '').length >= 7 && !YEARS.test(match[0])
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
