import type { ResumeItem, StructuredResume } from '@codehired/shared/api'
import type { TailorSuggestion } from '../services/agent.ts'
import type { DocumentParagraph } from './documents.ts'
import { resumeOrder } from './resumeStructure.ts'
import { nameInLine, type ResumeLine } from './tailorExport.ts'

// The full rewritten resume of "Tailor my application" (#135): the resume the result was written
// from, with every checked change in place, that the user edits before downloading it. Built here
// from the resume and the agent's changes, with no model call.
//
// Every line keeps where it came from: the resume line it was (`original`, with its id as `key`),
// the change in place (`suggestion`, which cites its sources and passed both checks), or the user.
// A line the user typed or edited is theirs: it is downloaded as they wrote it, and shown as not
// checked.

export interface DraftLine {
  // Unique in the draft: the resume line's id (`b12`, `L3`, `k1` for the skills list), the
  // change's id for a new line (`S3`), `u1` for a line the user added, or a fixed key (`name`)
  key: string
  // The resume's text, or null for a line it didn't have
  original: string | null
  suggestion: TailorSuggestion | null
  // The change is in place (a new line is in the resume); false puts the original back
  useSuggestion: boolean
  // What the resume says now
  text: string
  // Taken out by the user
  removed: boolean
  // A project's title line, over its bullets: downloaded like a role's heading, with no bullet
  title?: boolean
}

export interface DraftEntry {
  // A role, education entry or section's id (`r1`), or a fixed key (`summary`)
  key: string
  // "Backend Engineer | Initech | 2020 – 2024", or null
  heading: string | null
  // Lines downloaded as bullets ("• ")
  bullet: boolean
  lines: DraftLine[]
}

export interface DraftSection {
  key: string
  // "Experience", or null for the top (name and contact) and the file's paragraphs
  title: string | null
  entries: DraftEntry[]
}

export interface ResumeDraft {
  sections: DraftSection[]
}

// What a change puts on the page: a line, or the skills list as the list reads
export function suggestionText (suggestion: TailorSuggestion) {
  return suggestion.kind === 'skills' ? suggestion.skills.join(', ') : suggestion.text
}

function line (key: string, text: string): DraftLine {
  return { key, original: text, suggestion: null, useSuggestion: false, text, removed: false }
}

const joined = (parts: string[], separator: string) => parts.map((part) => part.trim()).filter(Boolean).join(separator)
const dates = (start: string, end: string) => joined([start, end], ' – ')

// Each change in its place: a replaced line takes the change's text; a new line goes after the line
// it names (after any new lines already there), or last under the header it names. A second change
// to one line goes right after it as a new line. A change whose place is gone is left out.
function applyChanges (sections: DraftSection[], suggestions: TailorSuggestion[]) {
  const anchors = new Map<string, string>()
  const place = (key: string) => {
    for (const section of sections) {
      for (const entry of section.entries) {
        const index = entry.lines.findIndex((l) => l.key === key)
        if (index >= 0) return { entry, index }
      }
    }
    return null
  }
  const insertAfter = (key: string, added: DraftLine) => {
    const found = place(key)
    if (!found) return false
    let index = found.index + 1
    while (anchors.get(found.entry.lines[index]?.key ?? '') === key) index += 1
    found.entry.lines.splice(index, 0, added)
    anchors.set(added.key, key)
    return true
  }
  const added = (suggestion: TailorSuggestion): DraftLine =>
    ({ key: suggestion.id, original: null, suggestion, useSuggestion: true, text: suggestionText(suggestion), removed: false })

  for (const suggestion of suggestions) {
    if (suggestion.kind === 'add') {
      if (insertAfter(suggestion.after, added(suggestion))) continue
      const entry = sections.flatMap((s) => s.entries).find((e) => e.key === suggestion.after)
      entry?.lines.push(added(suggestion))
      continue
    }
    const found = place(suggestion.replaces)
    const target = found?.entry.lines[found.index]
    if (!found || !target) continue
    if (target.suggestion) {
      insertAfter(target.key, added(suggestion))
      continue
    }
    found.entry.lines[found.index] = { ...target, suggestion, useSuggestion: true, text: suggestionText(suggestion) }
  }
  return { sections }
}

// The structured resume the user reviewed: name, headline and contact lines, then each part under
// its heading, in the order the file has them (#331), as the download lays it out
export function structuredDraft (resume: StructuredResume, contact: string[], suggestions: TailorSuggestion[]): ResumeDraft {
  const items = (list: ResumeItem[]) => list.map((item) => ({ ...line(item.id, item.text), ...(item.title && { title: true }) }))
  const top = [
    ...(resume.name.trim() ? [line('name', resume.name)] : []),
    ...(resume.headline.trim() ? [line('headline', resume.headline)] : []),
    ...contact.map((text, index) => line(`contact${index + 1}`, text))
  ]
  const hasSkills = resume.skills.length > 0 || suggestions.some((s) => s.kind === 'skills')
  const parts: DraftSection[] = [
    { key: 'summary', title: 'Summary', entries: [{ key: 'summary', heading: null, bullet: false, lines: items(resume.summary) }] },
    {
      key: 'experience',
      title: 'Experience',
      entries: resume.experience.map((role) => ({
        key: role.id,
        heading: joined([role.title, role.company, role.location, dates(role.start, role.end)], ' | '),
        bullet: true,
        lines: items(role.bullets)
      }))
    },
    {
      key: 'education',
      title: 'Education',
      entries: resume.education.map((entry) => ({
        key: entry.id,
        heading: joined([entry.degree, entry.school, dates(entry.start, entry.end)], ' | '),
        bullet: true,
        lines: items(entry.details)
      }))
    },
    {
      key: 'skills',
      title: 'Skills',
      entries: hasSkills ? [{ key: 'skills', heading: null, bullet: false, lines: [line('k1', resume.skills.join(', '))] }] : []
    },
    ...resume.sections.map((section) => ({
      key: section.id,
      title: section.heading,
      entries: [{ key: section.id, heading: null, bullet: true, lines: items(section.items) }]
    }))
  ]
  const order = resumeOrder(resume)
  return applyChanges([
    { key: 'top', title: null, entries: [{ key: 'top', heading: null, bullet: false, lines: top }] },
    ...parts.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  ], suggestions)
}

// The bullet a file's line starts with, and the space after it: "- ", "• ". A hyphen or asterisk
// with no space after it belongs to the text ("-5% latency"). In step with the agent's claims.py
// (without_bullet)
const BULLET = /^\s*(?:[-–—*](?:\s+|$)|[•·▪●◦‣○■□➢➤►]\s*)+/u
const bulletOf = (text: string) => BULLET.exec(text)?.[0] ?? ''

// The file's lines hold their own bullets and a change comes without one (#295): it takes its
// line's, and a new line that of the line it goes after or, under a role's line, of the next one
function withBullets (lines: ResumeLine[], suggestions: TailorSuggestion[]) {
  const filled = lines.filter((l) => l.text)
  return suggestions.map((suggestion) => {
    if (suggestion.kind === 'skills') return suggestion
    const index = filled.findIndex((l) => l.id === (suggestion.kind === 'add' ? suggestion.after : suggestion.replaces))
    if (index < 0) return suggestion
    const own = bulletOf(filled[index]?.text ?? '')
    const bullet = own || (suggestion.kind === 'add' ? bulletOf(filled[index + 1]?.text ?? '') : '')
    return { ...suggestion, text: bullet + suggestion.text.replace(BULLET, '') }
  })
}

// The file's lines, without a reviewed resume: each run of lines between blank ones is a paragraph
export function linesDraft (lines: ResumeLine[], suggestions: TailorSuggestion[]): ResumeDraft {
  const sections: DraftSection[] = []
  let current: DraftLine[] = []
  const close = () => {
    if (current.length === 0) return
    const key = `p${sections.length + 1}`
    sections.push({ key, title: null, entries: [{ key, heading: null, bullet: false, lines: current }] })
    current = []
  }
  lines.forEach((resumeLine, index) => {
    if (!resumeLine.text) close()
    else current.push(line(resumeLine.id ?? `x${index + 1}`, resumeLine.text))
  })
  close()
  return applyChanges(sections, withBullets(lines, suggestions))
}

// --- Where a line stands ----------------------------------------------------------------------

export type LineOrigin = 'resume' | 'suggested' | 'edited' | 'yours'

// The text before the user's own edits: the change in place, or the resume's line
export function baseText (draftLine: DraftLine) {
  if (draftLine.suggestion && draftLine.useSuggestion) return suggestionText(draftLine.suggestion)
  return draftLine.original ?? ''
}

export function lineOrigin (draftLine: DraftLine): LineOrigin {
  if (draftLine.original === null && draftLine.suggestion === null) return 'yours'
  if (draftLine.text !== baseText(draftLine)) return 'edited'
  return draftLine.suggestion && draftLine.useSuggestion ? 'suggested' : 'resume'
}

// False for a line the download leaves out: removed, empty, or a new line the user turned down
export function inResume (draftLine: DraftLine) {
  if (draftLine.removed || !draftLine.text.trim()) return false
  return !(draftLine.original === null && draftLine.suggestion !== null && !draftLine.useSuggestion)
}

// Shown in "changes only": anything that isn't the resume's line as it was
export function isChanged (draftLine: DraftLine) {
  return draftLine.removed || lineOrigin(draftLine) !== 'resume' || !inResume(draftLine)
}

export function draftCounts (draft: ResumeDraft) {
  const lines = draft.sections.flatMap((s) => s.entries.flatMap((e) => e.lines))
  return {
    suggested: lines.filter((l) => !l.removed && lineOrigin(l) === 'suggested').length,
    yours: lines.filter((l) => !l.removed && inResume(l) && (lineOrigin(l) === 'edited' || lineOrigin(l) === 'yours')).length
  }
}

// --- Editing -----------------------------------------------------------------------------------

function mapLines (draft: ResumeDraft, update: (line: DraftLine) => DraftLine | null): ResumeDraft {
  return {
    sections: draft.sections.map((section) => ({
      ...section,
      entries: section.entries.map((entry) => ({
        ...entry,
        lines: entry.lines.flatMap((l) => {
          const next = update(l)
          return next ? [next] : []
        })
      }))
    }))
  }
}

export function setLineText (draft: ResumeDraft, key: string, text: string) {
  return mapLines(draft, (l) => (l.key === key ? { ...l, text } : l))
}

// Puts the change in place, or the resume's line back; the user's edits to the line go with it
export function chooseSuggestion (draft: ResumeDraft, key: string, use: boolean) {
  return mapLines(draft, (l) => {
    if (l.key !== key) return l
    const next = { ...l, useSuggestion: use, removed: false }
    return { ...next, text: baseText(next) }
  })
}

// Takes a line out, or back in; a line the user added is deleted
export function removeLine (draft: ResumeDraft, key: string, removed = true) {
  return mapLines(draft, (l) => {
    if (l.key !== key) return l
    if (removed && lineOrigin(l) === 'yours') return null
    return { ...l, removed }
  })
}

// A new empty line of the user's own, last under the entry; returns the draft and the line's key
export function addOwnLine (draft: ResumeDraft, entryKey: string): [ResumeDraft, string] {
  const keys = new Set(draft.sections.flatMap((s) => s.entries.flatMap((e) => e.lines.map((l) => l.key))))
  let n = 1
  while (keys.has(`u${n}`)) n += 1
  const key = `u${n}`
  const own: DraftLine = { key, original: null, suggestion: null, useSuggestion: false, text: '', removed: false }
  return [{
    sections: draft.sections.map((section) => ({
      ...section,
      entries: section.entries.map((entry) => (entry.key === entryKey ? { ...entry, lines: [...entry.lines, own] } : entry))
    }))
  }, key]
}

// --- The download ------------------------------------------------------------------------------

// The resume as paragraphs: each section's title, each entry's heading and lines, a blank paragraph
// between sections. A section left with nothing is left out. The name, the section titles and the
// entries' headings are marked as headings; every other line is plain text.
export function draftParagraphs (draft: ResumeDraft): DocumentParagraph[] {
  const blocks: DocumentParagraph[][] = []
  for (const section of draft.sections) {
    const block: DocumentParagraph[] = []
    for (const entry of section.entries) {
      const lines = entry.lines.filter(inResume).map((l): DocumentParagraph => {
        const text = l.text.trim()
        // The name is the structured resume's own first line; the file's lines have no name to find
        if (section.key === 'top' && l.key === 'name') return { text, kind: 'name' }
        return l.title ? { text, kind: 'entry' } : `${entry.bullet ? '• ' : ''}${text}`
      })
      if (entry.heading) block.push({ text: entry.heading, kind: 'entry' })
      block.push(...lines)
    }
    if (block.length > 0) blocks.push(section.title ? [{ text: section.title, kind: 'section' }, ...block] : block)
  }
  return blocks.flatMap((block, index) => (index > 0 ? ['', ...block] : block))
}

// The candidate's name as the resume says it now, for the cover letter (#346): the reviewed resume's
// name, or the file's first line when it is clearly a name. '' when there is none, or it was removed
export function draftName (draft: ResumeDraft): string {
  const lines = draft.sections.flatMap((s) => s.entries.flatMap((e) => e.lines)).filter(inResume)
  const name = lines.find((l) => l.key === 'name')
  if (name) return name.text.trim()
  return nameInLine(lines.find((l) => l.key === 'L1')?.text ?? '')
}

// --- Word diff ---------------------------------------------------------------------------------

export interface DiffPart {
  text: string
  change: 'same' | 'removed' | 'added'
}

// Words, the spaces between them, and commas, semicolons and colons on their own: "Python, AWS"
// and "AWS, Python" share both names
const TOKEN = /\s+|[,;:]|[^\s,;:]+/g

// The words of `before` and `after` in order, each kept, removed or added (the longest common
// subsequence of tokens)
export function wordDiff (before: string, after: string): DiffPart[] {
  const a = before.match(TOKEN) ?? []
  const b = after.match(TOKEN) ?? []
  const word = (words: string[], i: number) => words[i] ?? ''
  // A shared word counts for more than a shared space or comma, so the words line up
  const weight = (token: string) => (/^[\s,;:]+$/.test(token) ? 1 : 3)
  // common[i][j]: how much a[i..] and b[j..] have in common, as a flat array
  const width = b.length + 1
  const common = new Uint16Array((a.length + 1) * width)
  const at = (i: number, j: number) => common[i * width + j] ?? 0
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] = word(a, i) === word(b, j) ? at(i + 1, j + 1) + weight(word(a, i)) : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const parts: DiffPart[] = []
  const push = (text: string, change: DiffPart['change']) => {
    const last = parts.at(-1)
    if (last && last.change === change) last.text += text
    else parts.push({ text, change })
  }
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && word(a, i) === word(b, j) && at(i, j) === at(i + 1, j + 1) + weight(word(a, i))) {
      push(b[j] ?? '', 'same')
      i += 1
      j += 1
    } else if (j < b.length && (i === a.length || at(i, j + 1) >= at(i + 1, j))) {
      push(b[j] ?? '', 'added')
      j += 1
    } else {
      push(a[i] ?? '', 'removed')
      i += 1
    }
  }
  return parts
}
