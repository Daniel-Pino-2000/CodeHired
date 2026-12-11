import type { Tailoring, TailorSource, TailorSuggestion } from '../services/agent.ts'

// What "Tailor my application" (#135) lets the user download: the cover letter, and their resume
// with the suggested changes they accepted. Built here from the agent's result and the resume's
// stored text, with no model call.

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

const lineNumber = (id: string) => (/^L(\d+)$/.exec(id) ? Number(id.slice(1)) : Infinity)

// The resume line a suggestion takes the place of: the first one it cites. The other lines it
// cites back it up and stay.
export function replacedLine (suggestion: TailorSuggestion): string | null {
  const ids = suggestion.sources.filter((id) => lineNumber(id) !== Infinity)
  if (ids.length === 0) return null
  return ids.reduce((first, id) => (lineNumber(id) < lineNumber(first) ? id : first))
}

// The resume as paragraphs, each accepted suggestion in place of the line it replaces (two on the
// same line both go there, in order). Runs of blank lines become one; leading and trailing go.
export function tailoredResume (lines: ResumeLine[], suggestions: TailorSuggestion[]): string[] {
  const replacing = new Map<string, string[]>()
  for (const suggestion of suggestions) {
    const id = replacedLine(suggestion)
    if (id) replacing.set(id, [...(replacing.get(id) ?? []), suggestion.text])
  }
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
