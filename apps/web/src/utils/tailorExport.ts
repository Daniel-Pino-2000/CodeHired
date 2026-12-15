import type { ReviewedResume, StructuredResume } from '@codehired/shared/api'
import type { Tailoring, TailorSource, TailorSuggestion } from '../services/agent.ts'

// What "Tailor my application" (#135) lets the user download: the cover letter, and their resume
// with the suggested changes they accepted. Built here from the agent's result and the resume the
// result was written from, with no model call: the structured resume the user reviewed, or the
// file's stored text when they haven't reviewed one.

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
      const line = byId.get(source.id)
      return line !== undefined && sameLine(line, source.text)
    })
}

// Each replaced line's id, with the suggestions that take its place (`replaces`, the first line a
// suggestion cites: the agent picks it), in order
function replacements (suggestions: TailorSuggestion[]) {
  const replacing = new Map<string, string[]>()
  for (const suggestion of suggestions) {
    const id = suggestion.replaces
    if (id) replacing.set(id, [...(replacing.get(id) ?? []), suggestion.text])
  }
  return replacing
}

// The resume as paragraphs, each accepted suggestion in place of the line it replaces (two on the
// same line both go there, in order). Runs of blank lines become one; leading and trailing go.
export function tailoredResume (lines: ResumeLine[], suggestions: TailorSuggestion[]): string[] {
  const replacing = replacements(suggestions)
  const out: string[] = []
  for (const line of lines) {
    const texts = (line.id && replacing.get(line.id)) || [line.text]
    for (const text of texts) {
      if (text || (out.length > 0 && out.at(-1) !== '')) out.push(text)
    }
  }
  while (out.at(-1) === '') out.pop()
  return out
}

// The cover letter as paragraphs; a closing such as "Sincerely,\nAda" keeps its line breaks
export function letterParagraphs (result: Pick<Tailoring, 'greeting' | 'cover_letter' | 'closing'>): string[] {
  return [result.greeting, ...result.cover_letter.map((p) => p.text), result.closing]
    .map((text) => text.trim())
    .filter(Boolean)
}

// --- From the structured resume the user reviewed ------------------------------------------------

// False when the reviewed resume isn't the one the result was written from (reviewed again since),
// or a line a suggestion replaces is gone
export function matchesReviewed (reviewed: ReviewedResume, result: Pick<Tailoring, 'resume_reviewed_at' | 'suggestions'>) {
  if (reviewed.reviewedAt !== result.resume_reviewed_at) return false
  const { resume } = reviewed
  const ids = new Set([
    ...resume.summary,
    ...resume.experience.flatMap((role) => role.bullets),
    ...resume.education.flatMap((entry) => entry.details),
    ...resume.sections.flatMap((section) => section.items)
  ].map((item) => item.id))
  return result.suggestions.every((suggestion) => ids.has(suggestion.replaces))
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

const joined = (parts: string[], separator: string) => parts.map((part) => part.trim()).filter(Boolean).join(separator)
const dates = (start: string, end: string) => joined([start, end], ' – ')

// The reviewed resume as paragraphs: name, headline and contact lines, then each part under its
// heading, each accepted suggestion in place of the line it replaces
export function structuredResume (resume: StructuredResume, contact: string[], suggestions: TailorSuggestion[]): string[] {
  const replacing = replacements(suggestions)
  const lines = (items: { id: string, text: string }[], bullet: string) =>
    items.flatMap((item) => (replacing.get(item.id) ?? [item.text]).map((text) => `${bullet}${text}`))
  const blocks: string[][] = [
    [resume.name, resume.headline, ...contact].filter((text) => text.trim()),
    resume.summary.length > 0 ? ['Summary', ...lines(resume.summary, '')] : [],
    resume.experience.length > 0
      ? ['Experience', ...resume.experience.flatMap((role) => [
          joined([role.title, role.company, role.location, dates(role.start, role.end)], ' | '),
          ...lines(role.bullets, '• ')
        ])]
      : [],
    resume.education.length > 0
      ? ['Education', ...resume.education.flatMap((entry) => [
          joined([entry.degree, entry.school, dates(entry.start, entry.end)], ' | '),
          ...lines(entry.details, '• ')
        ])]
      : [],
    resume.skills.length > 0 ? ['Skills', resume.skills.join(', ')] : [],
    ...resume.sections.map((section) => [section.heading, ...lines(section.items, '• ')])
  ]
  return blocks.filter((block) => block.length > 0).flatMap((block, index) => (index > 0 ? ['', ...block] : block))
}
