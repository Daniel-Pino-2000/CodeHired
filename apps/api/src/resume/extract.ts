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
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, { filter: (file) => file.name === DOCX_BODY && file.originalSize <= MAX_DOCX_XML_BYTES })
  } catch {
    throw new UnreadableResumeError("That Word file couldn't be opened. Try saving it again as .docx.")
  }
  const body = files[DOCX_BODY]
  if (!body) throw new UnreadableResumeError('Upload a PDF or a Word (.docx) file')

  const xml = new TextDecoder().decode(body)
  return finish(decodeXmlEntities(
    xml
      // Field codes (a hyperlink's target) and deleted tracked changes aren't text a reader sees
      .replace(/<w:(instrText|delText)\b[^>]*>[\s\S]*?<\/w:\1>/g, '')
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:(br|cr)\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]*>/g, '')
  ))
}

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
