import { unzipSync } from 'fflate'
import type { ResumeContentType } from '../types.js'

// Reading uploaded resumes (#114). Every file is untrusted: its type comes from its first bytes,
// never from its name or the type the browser sent, and every step has a size cap.

export const PDF: ResumeContentType = 'application/pdf'
export const DOCX: ResumeContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export const RESUME_EXTENSIONS: Record<ResumeContentType, string> = { [PDF]: 'pdf', [DOCX]: 'docx' }

// A resume is a page or two; this keeps the text of a 30-page CV and stops a huge one
export const MAX_RESUME_TEXT_CHARS = 50_000
// Pages read from a PDF. Text past them is left out (and the text marked truncated)
export const MAX_PDF_PAGES = 30
// The uncompressed size of a DOCX's main XML part that is read at all: zip bombs stop here
const MAX_DOCX_XML_BYTES = 20 * 1024 * 1024
const DOCX_BODY = 'word/document.xml'
// Which paragraphs are list bullets: the lists' formats, and the styles that put one in a list
const DOCX_NUMBERING = 'word/numbering.xml'
const DOCX_STYLES = 'word/styles.xml'
const DOCX_PARTS = [DOCX_BODY, DOCX_NUMBERING, DOCX_STYLES]

export class UnreadableResumeError extends Error {}

const startsWith = (bytes: Uint8Array, prefix: number[]) => prefix.every((byte, i) => bytes[i] === byte)

// `%PDF-` for a PDF; a ZIP local file header for a DOCX, whose body part `contentType` confirms
export function sniffResumeType (bytes: Uint8Array): ResumeContentType | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return PDF
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return DOCX
  return null
}

export interface ExtractedText {
  text: string
  truncated: boolean
}

// The file's plain text, or UnreadableResumeError when it isn't a PDF or DOCX it claims to be
export async function extractResumeText (bytes: Uint8Array): Promise<{ contentType: ResumeContentType } & ExtractedText> {
  const contentType = sniffResumeType(bytes)
  if (contentType === PDF) return { contentType, ...await pdfText(bytes) }
  if (contentType === DOCX) return { contentType, ...docxText(bytes) }
  throw new UnreadableResumeError('Upload a PDF or a Word (.docx) file')
}

async function pdfText (bytes: Uint8Array): Promise<ExtractedText> {
  // Loaded on first use: PDF.js is large, and most requests never read a PDF
  const { getDocumentProxy } = await import('unpdf')
  let pdf
  try {
    // A copy: PDF.js takes ownership of the buffer it reads. Verbosity 0 (errors only) keeps
    // warnings that quote the file out of the logs.
    pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 })
  } catch {
    throw new UnreadableResumeError("That PDF couldn't be opened. Is it password-protected or damaged?")
  }
  try {
    const pages = Math.min(pdf.numPages, MAX_PDF_PAGES)
    const lines: string[] = []
    let length = 0
    for (let number = 1; number <= pages && length <= MAX_RESUME_TEXT_CHARS; number++) {
      const page = await pdf.getPage(number)
      const content = await page.getTextContent()
      let line = ''
      for (const item of content.items) {
        if (!('str' in item)) continue
        line += item.str
        if (item.hasEOL) {
          lines.push(line)
          length += line.length + 1
          line = ''
        }
      }
      lines.push(line, '')
      length += line.length + 2
    }
    const { text, truncated } = finish(lines.join('\n'))
    return { text, truncated: truncated || pdf.numPages > MAX_PDF_PAGES }
  } catch {
    throw new UnreadableResumeError("That PDF couldn't be read. Try saving it again as a PDF.")
  } finally {
    await pdf.loadingTask.destroy()
  }
}

function docxText (bytes: Uint8Array): ExtractedText {
  let files: Partial<Record<string, Uint8Array>>
  // Each part is unzipped once: a crafted file can list the same one thousands of times
  const unread = new Set(DOCX_PARTS)
  try {
    files = unzipSync(bytes, { filter: (file) => file.originalSize <= MAX_DOCX_XML_BYTES && unread.delete(file.name) })
  } catch {
    throw new UnreadableResumeError("That Word file couldn't be opened. Try saving it again as .docx.")
  }
  const body = files[DOCX_BODY]
  if (!body) throw new UnreadableResumeError('Upload a PDF or a Word (.docx) file')

  const text = (part?: Uint8Array) => (part ? new TextDecoder().decode(part) : '')
  const bulleted = markBullets(text(body), readNumbering(text(files[DOCX_NUMBERING])), readStyles(text(files[DOCX_STYLES])))
  return finish(withoutDoubledBullets(decodeXmlEntities(
    withoutHiddenText(bulleted)
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:(br|cr)\b[^<>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      // Tags are matched up to the next "<" at most, here and below: looking for a ">" past it
      // would read the rest of the file again from every "<" of a crafted one (#321)
      .replace(/<[^<>]*>/g, '')
  )))
}

// Field codes (a hyperlink's target) and deleted tracked changes aren't text a reader sees. One
// pass: once a name has no closing tag left, its other opening tags don't look for one
function withoutHiddenText (xml: string) {
  const opening = /<w:(instrText|delText)\b[^<>]*>/g
  const unclosed = new Set<string>()
  let kept = ''
  let from = 0
  for (let tag = opening.exec(xml); tag; tag = opening.exec(xml)) {
    // An empty tag (`<w:delText/>`) hides nothing, and has no closing tag (#325)
    if (tag[0].endsWith('/>')) continue
    const name = tag[1] ?? ''
    if (unclosed.has(name)) continue
    const closing = `</w:${name}>`
    const end = xml.indexOf(closing, opening.lastIndex)
    if (end === -1) {
      unclosed.add(name)
      continue
    }
    kept += xml.slice(from, tag.index)
    from = opening.lastIndex = end + closing.length
  }
  return kept + xml.slice(from)
}

// --- Word's list bullets (#317) ----------------------------------------------------------------
// A bullet in Word is list formatting, not text: without it, nothing says where a project's title
// ends and its bullets start. Each bulleted paragraph gets the "• " a PDF's text has. Each part is
// read in one pass over the tags that matter, so a crafted file costs no more than its size.

interface ListPlace { numId?: string, level?: string }
interface ParagraphStyle extends ListPlace { heading: boolean, basedOn?: string }

// Word's ids and names are short. A value past 1,000 characters is left out: comparing an id of
// megabytes again for each paragraph would take minutes (#321)
const attribute = (attributes: string, name: string) => new RegExp(`\\bw:${name}="([^"<]{0,1000})"`).exec(attributes)?.[1]

// Calls back for each opening and closing tag with one of these names, in order
function eachTag (xml: string, names: string, visit: (name: string, closing: boolean, attributes: string) => void) {
  for (const [, slash, name = '', attributes = ''] of xml.matchAll(new RegExp(`<(/?)w:(${names})(?=[\\s/>])([^<>]*)>`, 'g'))) {
    visit(name, slash === '/', attributes)
  }
}

// The format of each list level ("bullet", "decimal"...), by `numId:level`
function readNumbering (xml: string) {
  const abstract = new Map<string, string>()
  const formats = new Map<string, string>()
  const lists = new Map<string, string>()
  let abstractId = ''
  let numId = ''
  let level = ''
  eachTag(xml, 'abstractNum|num|lvl|numFmt|abstractNumId', (name, closing, attributes) => {
    const value = attribute(attributes, 'val') ?? ''
    if (name === 'abstractNum') abstractId = closing ? '' : attribute(attributes, 'abstractNumId') ?? ''
    else if (name === 'num') numId = closing ? '' : attribute(attributes, 'numId') ?? ''
    else if (name === 'abstractNumId') lists.set(numId, value)
    else if (name === 'lvl') level = closing ? '' : attribute(attributes, 'ilvl') ?? ''
    // A list may change a level of the definition it is made from
    else if (numId) formats.set(`${numId}:${level}`, value)
    else abstract.set(`${abstractId}:${level}`, value)
  })
  return (numId: string, level: string) => formats.get(`${numId}:${level}`) ?? abstract.get(`${lists.get(numId)}:${level}`)
}

// Each paragraph style's list ("List Bullet" has one) and whether it is a heading, with what it
// takes from the style it is based on
function readStyles (xml: string) {
  const styles = new Map<string, ParagraphStyle>()
  let style: ParagraphStyle | null = null
  eachTag(xml, 'style|name|basedOn|numId|ilvl', (name, closing, attributes) => {
    const value = attribute(attributes, 'val')
    if (name === 'style') {
      style = closing ? null : { heading: false }
      const id = attribute(attributes, 'styleId')
      if (style && id) styles.set(id, style)
    } else if (!style || closing) return
    // The name is in English whatever Word's language is; the id isn't
    else if (name === 'name') style.heading = /^(heading|title|subtitle)\b/i.test(value ?? '')
    else if (name === 'basedOn') style.basedOn = value
    else if (name === 'numId') style.numId = value
    else style.level = value
  })
  return (id: string | undefined): ParagraphStyle => {
    const found: ParagraphStyle = { heading: false }
    for (let steps = 0; id && steps < 10; steps++) {
      const next = styles.get(id)
      if (!next) break
      found.heading ||= next.heading
      found.numId ??= next.numId
      found.level ??= next.level
      id = next.basedOn
    }
    return found
  }
}

// The document with "• " at the start of each bulleted paragraph, where its properties end. A
// numbered list or a heading gets none, and a list whose format isn't known is taken as bullets
function markBullets (xml: string, formatOf: ReturnType<typeof readNumbering>, styleOf: ReturnType<typeof readStyles>) {
  let properties: (ListPlace & { style?: string }) | null = null
  // The properties a tracked change keeps from before it aren't the paragraph's
  let old = false
  return xml.replace(/<(\/?)w:(pPr|pPrChange|pStyle|numId|ilvl)(?=[\s/>])([^<>]*)>/g, (tag, slash: string, name: string, attributes: string) => {
    if (attributes.endsWith('/') && name.startsWith('pPr')) return tag
    if (name === 'pPrChange') old = slash === ''
    else if (old) return tag
    else if (name !== 'pPr') {
      if (properties) properties[name === 'pStyle' ? 'style' : name === 'numId' ? 'numId' : 'level'] = attribute(attributes, 'val')
    } else if (!slash) properties = {}
    else {
      const style = styleOf(properties?.style)
      const numId = properties?.numId ?? style.numId
      const level = properties?.level ?? style.level ?? '0'
      properties = null
      // List 0 is Word's "no list": it takes the paragraph out of its style's
      if (numId && numId !== '0' && !style.heading && (formatOf(numId, level) ?? 'bullet') === 'bullet') return `${tag}• `
    }
    return tag
  })
}

// An empty bullet, or one the user typed in a list paragraph as well, leaves no second mark
const withoutDoubledBullets = (text: string) =>
  text.replace(/^• [ \t\u00a0]*(?=\n|$|[•·▪●◦‣○■□➢➤►]|[-–—*][ \t])/gm, '')

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXmlEntities (text: string) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return XML_ENTITIES[name] ?? entity
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

// Tidy whitespace (one blank line between blocks at most), drop control characters, and cap it
function finish (raw: string): ExtractedText {
  const text = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (text.length <= MAX_RESUME_TEXT_CHARS) return { text, truncated: false }
  return { text: text.slice(0, MAX_RESUME_TEXT_CHARS).trimEnd(), truncated: true }
}
