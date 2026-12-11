// Plain documents (a cover letter, a resume) as DOCX and PDF files, made in the browser. Each
// paragraph is a string; a "\n" inside one is a line break, and an empty one is a blank line.
// The libraries load on first download only.

export interface PlainDocument {
  title: string
  paragraphs: string[]
}

export type DocumentFormat = 'docx' | 'pdf'

export const MIME_TYPES: Record<DocumentFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf'
}

const AUTHOR = 'CodeHired'

export async function toDocx ({ title, paragraphs }: PlainDocument): Promise<Blob> {
  const { Document, Packer, Paragraph, TextRun } = await import('docx')
  const children = paragraphs.map((text) => new Paragraph({
    children: text.split('\n').map((line, index) => new TextRun({ text: line, break: index > 0 ? 1 : undefined }))
  }))
  const document = new Document({
    title,
    creator: AUTHOR,
    styles: {
      // Sizes in half points, spacing in twentieths of a point
      default: { document: { run: { font: 'Calibri', size: 22 }, paragraph: { spacing: { after: 120 } } } }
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

// A4 in points, 2 cm margins, 11 pt Helvetica
const PAGE = { width: 595.28, height: 841.89, margin: 56.69 }
const FONT_SIZE = 11
const LINE_HEIGHT = 15
const PARAGRAPH_GAP = 6

// Helvetica covers Latin-1 and a few more (WinAnsi). Anything else loses its accents ("ő" → "o")
// or becomes "?", so the file always builds.
export function toEncodable (text: string, supported: Set<number>) {
  return Array.from(text.replace(/\t/g, ' '), (char) => {
    if (supported.has(char.codePointAt(0) ?? 0)) return char
    const plain = char.normalize('NFKD').replace(/\p{M}/gu, '')
    return plain && Array.from(plain).every((c) => supported.has(c.codePointAt(0) ?? 0)) ? plain : '?'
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

export async function toPdf ({ title, paragraphs }: PlainDocument): Promise<Blob> {
  const { PDFDocument, StandardFonts } = await import('pdf-lib')
  const pdf = await PDFDocument.create()
  pdf.setTitle(title)
  pdf.setAuthor(AUTHOR)
  pdf.setCreator(AUTHOR)
  pdf.setProducer(AUTHOR)
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const supported = new Set(font.getCharacterSet())
  const measure = (text: string) => font.widthOfTextAtSize(text, FONT_SIZE)
  const width = PAGE.width - 2 * PAGE.margin

  let page = pdf.addPage([PAGE.width, PAGE.height])
  let y = PAGE.height - PAGE.margin
  for (const paragraph of paragraphs) {
    const lines = toEncodable(paragraph, supported).split('\n').flatMap((line) => wrapLine(line, width, measure))
    for (const line of lines) {
      if (y - LINE_HEIGHT < PAGE.margin) {
        page = pdf.addPage([PAGE.width, PAGE.height])
        y = PAGE.height - PAGE.margin
      }
      y -= LINE_HEIGHT
      if (line) page.drawText(line, { x: PAGE.margin, y, size: FONT_SIZE, font })
    }
    y -= PARAGRAPH_GAP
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
