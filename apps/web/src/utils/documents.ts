import type { PDFObject, PDFPage, PDFRef } from 'pdf-lib'

// Documents (a cover letter, a resume) as DOCX and PDF files, made in the browser. Each paragraph
// is a string, or a heading (the resume's name, a section title, a role or school line); a "\n"
// inside one is a line break, and an empty one is a blank line. The libraries load on first
// download only.

// What a heading is: the resume's name, a section title ("Experience"), a role or school line
export type HeadingKind = 'name' | 'section' | 'entry'

export type DocumentParagraph = string | { text: string, kind: HeadingKind }

export interface PlainDocument {
  title: string
  paragraphs: DocumentParagraph[]
}

export type DocumentFormat = 'docx' | 'pdf'

export const MIME_TYPES: Record<DocumentFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf'
}

const AUTHOR = 'CodeHired'

export const paragraphText = (paragraph: DocumentParagraph) => (typeof paragraph === 'string' ? paragraph : paragraph.text)
export const headingKind = (paragraph: DocumentParagraph) => (typeof paragraph === 'string' ? null : paragraph.kind)

// Heading 1 is the name, 2 a section, 3 a role: Word's navigation pane and screen readers read these
const HEADING_LEVEL: Record<HeadingKind, 1 | 2 | 3> = { name: 1, section: 2, entry: 3 }

// Word's own heading styles, in the body font, black, with sizes in half points and spacing in
// twentieths of a point. Single column, no tables or text boxes: ATS parsers read it top to bottom.
const DOCX_HEADINGS = {
  heading1: { size: 36, before: 0, after: 80 },
  heading2: { size: 26, before: 120, after: 80 },
  heading3: { size: 22, before: 60, after: 60 }
} as const

export async function toDocx ({ title, paragraphs }: PlainDocument): Promise<Blob> {
  const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import('docx')
  const levels = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 }
  const children = paragraphs.map((paragraph) => {
    const kind = headingKind(paragraph)
    return new Paragraph({
      heading: kind ? levels[HEADING_LEVEL[kind]] : undefined,
      children: paragraphText(paragraph).split('\n').map((line, index) => new TextRun({ text: line, break: index > 0 ? 1 : undefined }))
    })
  })
  const heading = (level: keyof typeof DOCX_HEADINGS, outlineLevel: number) => ({
    run: { font: 'Calibri', size: DOCX_HEADINGS[level].size, bold: true, color: '000000' },
    paragraph: { spacing: { before: DOCX_HEADINGS[level].before, after: DOCX_HEADINGS[level].after }, keepNext: true, outlineLevel }
  })
  const document = new Document({
    title,
    creator: AUTHOR,
    styles: {
      default: {
        document: { run: { font: 'Calibri', size: 22 }, paragraph: { spacing: { after: 120 } } },
        heading1: heading('heading1', 0),
        heading2: heading('heading2', 1),
        heading3: heading('heading3', 2)
      }
    },
    sections: [{
      // 2 cm margins
      properties: { page: { margin: { top: 1134, right: 1134, bottom: 1134, left: 1134 } } },
      children
    }]
  })
  const blob = await Packer.toBlob(document)
  return new Blob([blob], { type: MIME_TYPES.docx })
}

// A4 in points, 2 cm margins, Helvetica
const PAGE = { width: 595.28, height: 841.89, margin: 56.69 }

interface TextStyle {
  bold: boolean
  size: number
  lineHeight: number
  // Space after the paragraph
  gap: number
  // The tag a screen reader gets
  tag: 'P' | 'H1' | 'H2' | 'H3'
}

const BODY: TextStyle = { bold: false, size: 11, lineHeight: 15, gap: 6, tag: 'P' }
const HEADING_STYLES: Record<HeadingKind, TextStyle> = {
  name: { bold: true, size: 18, lineHeight: 23, gap: 5, tag: 'H1' },
  section: { bold: true, size: 13, lineHeight: 17, gap: 5, tag: 'H2' },
  entry: { bold: true, size: 11, lineHeight: 15, gap: 5, tag: 'H3' }
}

// The bullets a resume's lines start with ("●", "▪", "➢"), and the two Word's symbol fonts leave
// in a file's text. Helvetica has only "•" and "·"
const LEADING_BULLETS = /^[\s•·▪●◦‣○■□➢➤►\uf0a7\uf0b7]+/gmu

// What reads the same with characters Helvetica has (#312). The model writes U+2011, a hyphen no
// line breaks at, inside words ("event‑driven"); the others come from a user's own file or edits
const LOOKALIKES = new Map([
  ['\u2010', '-'], ['\u2011', '-'], ['\u2212', '-'], ['\u2012', '–'], ['\u2015', '—'],
  ['\u2032', "'"], ['\u2033', '"'], ['\u02bc', '’'],
  ['→', '->'], ['←', '<-'], ['≥', '>='], ['≤', '<='], ['≈', '~'],
  // Letters that are no accented letter to Unicode, so NFKD keeps them whole
  ['ł', 'l'], ['Ł', 'L'], ['đ', 'd'], ['Đ', 'D'], ['ı', 'i']
])
// Line breaks other than "\n", and characters that show nothing: zero-width spaces and joiners,
// soft hyphens, an emoji's variation selectors, control characters
const OTHER_BREAKS = /\r\n|[\r\u2028\u2029]/gu
const INVISIBLE = /(?!\n)[\p{Cf}\p{Cc}\ufe00-\ufe0f]/gu

// Helvetica covers Latin-1 and a few more (WinAnsi). A line's own bullet it lacks becomes "•"
// (#299). Anything else becomes what reads the same, loses its accents ("ő" → "o") or, with
// nothing to stand for it, becomes "?", so the file always builds. Line breaks stay.
export function toEncodable (text: string, supported: Set<number>) {
  const has = (char: string) => char === '\n' || supported.has(char.codePointAt(0) ?? 0)
  // NFC: an accent some files keep apart from its letter ("e" + "´") joins it again
  const shown = text.normalize('NFC').replace(OTHER_BREAKS, '\n').replace(/[\t\v\f]/g, ' ').replace(INVISIBLE, '')
  const bulleted = has('•') ? shown.replace(LEADING_BULLETS, (start) => start.replace(/\S/gu, (char) => (has(char) ? char : '•'))) : shown
  return Array.from(bulleted, (char) => {
    if (has(char)) return char
    const plain = LOOKALIKES.get(char) ?? char.normalize('NFKD').replace(/\p{M}/gu, '')
    // A mark that joined no letter shows nothing by itself
    if (!plain) return ''
    return Array.from(plain).every(has) ? plain : '?'
  }).join('')
}

// Lines no wider than `width`; a word too long for a line is cut
export function wrapLine (text: string, width: number, measure: (text: string) => number): string[] {
  const lines: string[] = []
  let current = ''
  for (const word of text.split(' ').filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word
    if (measure(candidate) <= width) {
      current = candidate
      continue
    }
    if (current) lines.push(current)
    current = word
    while (measure(current) > width && current.length > 1) {
      let cut = current.length - 1
      while (cut > 1 && measure(current.slice(0, cut)) > width) cut -= 1
      lines.push(current.slice(0, cut))
      current = current.slice(cut)
    }
  }
  lines.push(current)
  return lines
}

// One paragraph as the structure tree and the bookmarks see it
interface Tagged {
  tag: TextStyle['tag']
  // The heading's own text, for the bookmarks
  title: string
  // Where its first line is, for the bookmarks
  first: { page: PDFPage, y: number }
  // Each line's place in its page's content (marked content ids)
  marks: { page: PDFPage, mcid: number }[]
}

export async function toPdf ({ title, paragraphs }: PlainDocument): Promise<Blob> {
  const { PDFDocument, PDFHexString, PDFName, PDFNumber, PDFOperator, PDFOperatorNames, StandardFonts } = await import('pdf-lib')
  const pdf = await PDFDocument.create()
  pdf.setTitle(title)
  pdf.setAuthor(AUTHOR)
  pdf.setCreator(AUTHOR)
  pdf.setProducer(AUTHOR)
  const fonts = { regular: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) }
  const supported = new Set(fonts.regular.getCharacterSet())
  const width = PAGE.width - 2 * PAGE.margin
  const { context } = pdf

  const pages: PDFPage[] = []
  const addPage = () => {
    const page = pdf.addPage([PAGE.width, PAGE.height])
    pages.push(page)
    return page
  }
  const nextMark = new Map<PDFPage, number>()
  const tagged: Tagged[] = []

  let page = addPage()
  let y = PAGE.height - PAGE.margin
  for (const paragraph of paragraphs) {
    const kind = headingKind(paragraph)
    const style = kind ? HEADING_STYLES[kind] : BODY
    const font = style.bold ? fonts.bold : fonts.regular
    const measure = (text: string) => font.widthOfTextAtSize(text, style.size)
    const text = paragraphText(paragraph)
    const printed = toEncodable(text, supported)
    const lines = printed.split('\n').flatMap((line) => wrapLine(line, width, measure))
    // A heading never ends a page: it needs room for the line after it
    if (kind && y - lines.length * style.lineHeight - BODY.lineHeight < PAGE.margin) {
      page = addPage()
      y = PAGE.height - PAGE.margin
    }
    const item: Tagged | null = printed.trim() ? { tag: style.tag, title: text.replace(/\s+/g, ' ').trim(), first: { page, y: y - style.lineHeight }, marks: [] } : null
    for (const line of lines) {
      if (y - style.lineHeight < PAGE.margin) {
        page = addPage()
        y = PAGE.height - PAGE.margin
        if (item && item.marks.length === 0) item.first = { page, y: y - style.lineHeight }
      }
      y -= style.lineHeight
      if (!line) continue
      if (!item) {
        page.drawText(line, { x: PAGE.margin, y, size: style.size, font })
        continue
      }
      const mcid = nextMark.get(page) ?? 0
      nextMark.set(page, mcid + 1)
      item.marks.push({ page, mcid })
      page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of(style.tag), `<</MCID ${mcid}>>`]))
      page.drawText(line, { x: PAGE.margin, y, size: style.size, font })
      page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent, []))
    }
    if (item) tagged.push(item)
    y -= style.gap
  }

  // Tags: a structure tree of the document's headings (H1-H3) and paragraphs (P), so a screen
  // reader and a PDF reader's tag pane tell a heading from a line
  const root = context.nextRef()
  const documentRef = context.nextRef()
  const parentTree = context.nextRef()
  const itemRefs = tagged.map(() => context.nextRef())
  const parents = new Map<PDFPage, Map<number, PDFRef>>()
  tagged.forEach((item, index) => {
    const ref = itemRefs[index]
    if (!ref) return
    context.assign(ref, context.obj({
      Type: 'StructElem',
      S: item.tag,
      P: documentRef,
      K: item.marks.map(({ page: markPage, mcid }) => context.obj({ Type: 'MCR', Pg: markPage.ref, MCID: mcid }))
    }))
    for (const { page: markPage, mcid } of item.marks) {
      const byMark = parents.get(markPage) ?? new Map()
      byMark.set(mcid, ref)
      parents.set(markPage, byMark)
    }
  })
  const numbers = context.obj([])
  pages.forEach((pdfPage, index) => {
    const byMark = parents.get(pdfPage)
    if (!byMark) return
    pdfPage.node.set(PDFName.of('StructParents'), PDFNumber.of(index))
    const list = context.obj(Array.from({ length: (nextMark.get(pdfPage) ?? 0) }, (_, mcid) => byMark.get(mcid) ?? context.obj(null)))
    numbers.push(PDFNumber.of(index))
    numbers.push(list)
  })
  context.assign(parentTree, context.obj({ Nums: numbers }))
  context.assign(documentRef, context.obj({ Type: 'StructElem', S: 'Document', P: root, K: itemRefs }))
  context.assign(root, context.obj({ Type: 'StructTreeRoot', K: [documentRef], ParentTree: parentTree, ParentTreeNextKey: pages.length }))
  pdf.catalog.set(PDFName.of('StructTreeRoot'), root)
  pdf.catalog.set(PDFName.of('MarkInfo'), context.obj({ Marked: true }))
  pdf.catalog.set(PDFName.of('ViewerPreferences'), context.obj({ DisplayDocTitle: true }))

  // Bookmarks: the headings, the name over its sections over their roles
  interface Bookmark { ref: PDFRef, item: Tagged, level: number, children: Bookmark[] }
  const tops: Bookmark[] = []
  const stack: Bookmark[] = []
  for (const item of tagged) {
    const level = Number(item.tag.slice(1))
    if (item.tag === 'P') continue
    const node: Bookmark = { ref: context.nextRef(), item, level, children: [] }
    while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop()
    ;(stack.at(-1)?.children ?? tops).push(node)
    stack.push(node)
  }
  const descendants = (node: Bookmark): number => node.children.reduce((sum, child) => sum + 1 + descendants(child), 0)
  const writeBookmarks = (nodes: Bookmark[], parent: PDFRef) => {
    nodes.forEach((node, index) => {
      const entry: Record<string, PDFObject> = {
        Title: PDFHexString.fromText(node.item.title),
        Parent: parent,
        Dest: context.obj([node.item.first.page.ref, 'XYZ', PAGE.margin, node.item.first.y + HEADING_STYLES.entry.lineHeight, null])
      }
      const previous = nodes[index - 1]
      const next = nodes[index + 1]
      if (previous) entry.Prev = previous.ref
      if (next) entry.Next = next.ref
      const [firstChild, lastChild] = [node.children.at(0), node.children.at(-1)]
      if (firstChild && lastChild) {
        entry.First = firstChild.ref
        entry.Last = lastChild.ref
        entry.Count = PDFNumber.of(descendants(node))
      }
      context.assign(node.ref, context.obj(entry))
      writeBookmarks(node.children, node.ref)
    })
  }
  const first = tops.at(0)
  const last = tops.at(-1)
  if (first && last) {
    const outlines = context.nextRef()
    writeBookmarks(tops, outlines)
    context.assign(outlines, context.obj({ Type: 'Outlines', First: first.ref, Last: last.ref, Count: tops.reduce((sum, node) => sum + 1 + descendants(node), 0) }))
    pdf.catalog.set(PDFName.of('Outlines'), outlines)
  }

  const bytes = await pdf.save()
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: MIME_TYPES.pdf })
}

export const buildDocument = (format: DocumentFormat, document: PlainDocument) =>
  format === 'docx' ? toDocx(document) : toPdf(document)

// Hands the file to the browser as a download
export function saveFile (blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  // After the click has started the download
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
