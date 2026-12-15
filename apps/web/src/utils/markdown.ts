// A small Markdown reader for the assistant's answers (#193). The model writes Markdown without
// being asked, and its answers can quote job postings, which are untrusted text. So this reads only
// a safe subset into plain data, and the Markdown component turns that data into React elements:
// nothing here is ever HTML, so `<img onerror=…>` in an answer stays text.
//
// Blocks: paragraphs, headings (shown as bold lines), bullet and numbered lists (nested by indent),
// code blocks, tables and rules. Inline: bold, italic, inline code, links and bare http(s) URLs.
// Anything else is shown as the text it is.

export type Inline =
  | string
  | { type: 'break' }
  | { type: 'strong' | 'em', children: Inline[] }
  | { type: 'code', text: string }
  | { type: 'link', href: SafeHref, children: Inline[] }

export interface ListItem {
  content: Inline[]
  lists: ListBlock[]
}

export interface ListBlock {
  type: 'list'
  ordered: boolean
  start: number
  items: ListItem[]
}

export type Block =
  | { type: 'paragraph' | 'heading', content: Inline[] }
  | ListBlock
  | { type: 'code', text: string }
  | { type: 'rule' }
  | { type: 'table', header: Inline[][], rows: Inline[][][] }

// `internal` is a path on this site (opened in the same tab, so the conversation stays);
// `external` an http(s) address (opened in a new tab)
export type SafeHref = { kind: 'internal', path: string } | { kind: 'external', url: string }

const SITE = 'https://codehired.invalid'

// Only http(s) addresses and paths on this site. A path is resolved the way a browser would, so
// `//evil.example`, `/\evil.example` or a tab hidden in it can't point to another site; anything
// else (`javascript:`, `data:`, `mailto:`, a relative `jobs/1`) gives null and stays plain text.
export function safeHref (raw: string, origin = typeof window === 'undefined' ? SITE : window.location.origin): SafeHref | null {
  const href = raw.trim()
  if (href.startsWith('/')) {
    let url: URL
    try { url = new URL(href, SITE) } catch { return null }
    if (url.origin !== SITE) return null
    return { kind: 'internal', path: url.pathname + url.search + url.hash }
  }
  if (!/^https?:\/\//i.test(href)) return null
  let url: URL
  try { url = new URL(href) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  // A full address of this site is a path on it too
  if (url.origin === origin) return { kind: 'internal', path: url.pathname + url.search + url.hash }
  return { kind: 'external', url: url.href }
}

// ---- Inline ----

const PUNCTUATION = /[!-/:-@[-`{-~]/
const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char)
const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char)

// The closing delimiter of `**bold**`, `*italic*`, `__bold__` or `_italic_` that starts at `from`:
// it must follow a non-space, and a single `*` or `_` must not be half of a double one. An
// underscore also closes only at the end of a word, so snake_case names stay as they are.
function findClosing (text: string, delimiter: string, from: number) {
  for (let at = text.indexOf(delimiter, from); at !== -1; at = text.indexOf(delimiter, at + 1)) {
    if (at === from || isSpace(text[at - 1])) continue
    const char = delimiter[0]
    if (delimiter.length === 1 && (text[at + 1] === char || text[at - 1] === char)) continue
    if (char === '_' && isWordChar(text[at + delimiter.length])) continue
    // `***both***`: the bold closes on the last two of the three
    if (delimiter.length === 2 && text[at + 2] === char) return at + 1
    return at
  }
  return -1
}

// The index of the `]` that closes the `[` at `open`, or -1
function findBracket (text: string, open: number, left: string, right: string) {
  let depth = 0
  for (let at = open; at < text.length; at++) {
    if (text[at] === '\\') { at++; continue }
    if (text[at] === left) depth++
    else if (text[at] === right && --depth === 0) return at
  }
  return -1
}

// A bare address ends at a space; trailing punctuation and an unmatched `)` belong to the sentence
function bareUrlEnd (text: string, start: number) {
  let end = start
  while (end < text.length && !/[\s<>]/.test(text.charAt(end))) end++
  for (;;) {
    const last = text.charAt(end - 1)
    if (/[.,;:!?'"*_]/.test(last)) { end--; continue }
    if (last === ')') {
      const url = text.slice(start, end)
      if ((url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) { end--; continue }
    }
    return end
  }
}

export function parseInline (text: string): Inline[] {
  const out: Inline[] = []
  let plain = ''
  const flush = () => {
    if (plain) out.push(plain)
    plain = ''
  }

  let at = 0
  while (at < text.length) {
    const char = text[at]
    const rest = text.slice(at)

    if (char === '\\' && PUNCTUATION.test(text[at + 1] ?? '')) {
      plain += text[at + 1]
      at += 2
      continue
    }

    if (char === '\n') {
      flush()
      out.push({ type: 'break' })
      at++
      continue
    }

    if (char === '`') {
      const run = /^`+/.exec(rest)![0]
      const close = text.indexOf(run, at + run.length)
      if (close !== -1) {
        flush()
        out.push({ type: 'code', text: text.slice(at + run.length, close).replace(/\n/g, ' ').trim() })
        at = close + run.length
        continue
      }
      plain += run
      at += run.length
      continue
    }

    if (char === '[') {
      const close = findBracket(text, at, '[', ']')
      if (close !== -1 && text[close + 1] === '(') {
        const end = findBracket(text, close + 1, '(', ')')
        if (end !== -1) {
          // `[text](url "title")` or `[text](<url>)`: the title is dropped
          const target = text.slice(close + 2, end).trim().replace(/\s+(["'(]).*$/s, '').replace(/^<(.*)>$/s, '$1')
          const href = safeHref(target)
          const label = parseInline(text.slice(at + 1, close))
          flush()
          // A link that isn't allowed keeps only its words
          if (href) out.push({ type: 'link', href, children: label })
          else out.push(...label)
          at = end + 1
          continue
        }
      }
    }

    if (char === '<') {
      const auto = /^<(https?:\/\/[^\s<>]+)>/i.exec(rest)
      const url = auto?.[1]
      const href = url && safeHref(url)
      if (auto && url && href) {
        flush()
        out.push({ type: 'link', href, children: [url] })
        at += auto[0].length
        continue
      }
    }

    if ((char === 'h' || char === 'H') && /^https?:\/\//i.test(rest) && !isWordChar(text[at - 1])) {
      const end = bareUrlEnd(text, at)
      const url = text.slice(at, end)
      const href = safeHref(url)
      if (href) {
        flush()
        out.push({ type: 'link', href, children: [url] })
        at = end
        continue
      }
    }

    if (char === '*' || char === '_') {
      const double = text[at + 1] === char
      const delimiter = double ? char + char : char
      const start = at + delimiter.length
      // An opening delimiter is followed by a non-space; `_` must also start a word
      const opens = !isSpace(text[start]) && !(char === '_' && isWordChar(text[at - 1]))
      const close = opens ? findClosing(text, delimiter, start) : -1
      if (close !== -1) {
        flush()
        out.push({ type: double ? 'strong' : 'em', children: parseInline(text.slice(start, close)) })
        at = close + delimiter.length
        continue
      }
      plain += delimiter
      at = start
      continue
    }

    plain += char
    at++
  }
  flush()
  return out
}

// ---- Blocks ----

const BLANK = /^\s*$/
const FENCE = /^\s*(`{3,}|~{3,})/
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(\s+#+)?\s*$/
const LIST_ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

const indentOf = (spaces: string) => spaces.replace(/\t/g, '    ').length

function splitRow (line: string) {
  const cells = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/)
  return cells.map((cell) => parseInline(cell.trim().replace(/\\\|/g, '|')))
}

interface ListEntry { indent: number, ordered: boolean, start: number, text: string }

// Lists from their items in order: an item indented past the one before it starts a list inside it
function buildList (entries: ListEntry[], from: number, parentIndent: number): [ListBlock, number] {
  const first = entries[from]!
  const list: ListBlock = { type: 'list', ordered: first.ordered, start: first.start, items: [] }
  let at = from
  for (let entry = entries[at]; entry && entry.indent > parentIndent; entry = entries[at]) {
    const last = list.items.at(-1)
    if (entry.indent > first.indent && last) {
      const [inner, next] = buildList(entries, at, first.indent)
      last.lists.push(inner)
      at = next
      continue
    }
    // A bullet after numbers (or the other way round) starts a new list
    if (entry.ordered !== list.ordered) break
    list.items.push({ content: parseInline(entry.text), lists: [] })
    at++
  }
  return [list, at]
}

export function parseMarkdown (source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const line = (at: number) => lines[at] ?? ''
  const isTableStart = (at: number) =>
    line(at).includes('|') && line(at + 1).includes('|') && TABLE_DIVIDER.test(line(at + 1))
  // A line that starts a block of its own, and so ends a paragraph
  const startsBlock = (at: number) =>
    [FENCE, RULE, HEADING, LIST_ITEM].some((pattern) => pattern.test(line(at))) || isTableStart(at)

  const blocks: Block[] = []
  let at = 0

  while (at < lines.length) {
    const current = line(at)

    if (BLANK.test(current)) {
      at++
      continue
    }

    const fence = FENCE.exec(current)?.[1]
    if (fence) {
      const body: string[] = []
      at++
      while (at < lines.length && !line(at).trim().startsWith(fence)) body.push(line(at++))
      at++
      blocks.push({ type: 'code', text: body.join('\n') })
      continue
    }

    if (RULE.test(current)) {
      blocks.push({ type: 'rule' })
      at++
      continue
    }

    const heading = HEADING.exec(current)
    if (heading) {
      blocks.push({ type: 'heading', content: parseInline(heading[1] ?? '') })
      at++
      continue
    }

    if (isTableStart(at)) {
      const header = splitRow(current)
      const rows: Inline[][][] = []
      at += 2
      while (at < lines.length && line(at).includes('|') && !BLANK.test(line(at))) rows.push(splitRow(line(at++)))
      blocks.push({ type: 'table', header, rows })
      continue
    }

    if (LIST_ITEM.test(current)) {
      const entries: ListEntry[] = []
      while (at < lines.length) {
        const item = LIST_ITEM.exec(line(at))
        if (item && !RULE.test(line(at))) {
          entries.push({ indent: indentOf(item[1] ?? ''), ordered: item[3] !== undefined, start: Number(item[3] ?? 1), text: item[4] ?? '' })
          at++
          continue
        }
        if (BLANK.test(line(at))) {
          // A blank line ends the list unless an item or an indented line comes next
          let next = at + 1
          while (next < lines.length && BLANK.test(line(next))) next++
          const after = line(next)
          if (next < lines.length && (LIST_ITEM.test(after) || /^\s{2,}\S/.test(after)) && !RULE.test(after)) {
            at = next
            continue
          }
          break
        }
        const last = entries.at(-1)
        if (!last || startsBlock(at)) break
        // The item goes on, on a line of its own
        last.text += '\n' + line(at).trim()
        at++
      }
      for (let from = 0; from < entries.length;) {
        const [list, next] = buildList(entries, from, -1)
        blocks.push(list)
        from = next
      }
      continue
    }

    // A paragraph keeps its line breaks: the model writes one line per thought
    const paragraph = [current.trim()]
    at++
    while (at < lines.length && !BLANK.test(line(at)) && !startsBlock(at)) paragraph.push(line(at++).trim())
    blocks.push({ type: 'paragraph', content: parseInline(paragraph.join('\n')) })
  }
  return blocks
}
