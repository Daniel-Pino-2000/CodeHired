// @vitest-environment node
// pdf-lib and docx check their buffers against Node's own Uint8Array, which jsdom replaces
import { strFromU8, unzipSync } from 'fflate'
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, type PDFRef } from 'pdf-lib'
import { describe, expect, test } from 'vitest'
import { MIME_TYPES, type PlainDocument, toDocx, toEncodable, toPdf, wrapLine } from './documents.ts'
import { draftParagraphs, linesDraft } from './resumeDraft.ts'
import { letterParagraphs, resumeLines, signedClosing } from './tailorExport.ts'

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())

const RESUME: PlainDocument = {
  title: 'Resume',
  paragraphs: [
    { text: 'Ada Lovelace', kind: 'name' },
    'ada@example.com',
    '',
    { text: 'Experience', kind: 'section' },
    { text: 'Backend Engineer | Initech | 2020 – 2024', kind: 'entry' },
    '• Built Python APIs on AWS',
    '',
    { text: 'Skills', kind: 'section' },
    'Python, AWS'
  ]
}

describe('wrapLine', () => {
  const measure = (text: string) => text.length

  test('breaks between words to fit the width', () => {
    expect(wrapLine('one two three four', 9, measure)).toEqual(['one two', 'three', 'four'])
  })

  test('cuts a word longer than a line', () => {
    expect(wrapLine('abcdefghij xy', 4, measure)).toEqual(['abcd', 'efgh', 'ij', 'xy'])
  })

  test('keeps an empty line', () => {
    expect(wrapLine('', 10, measure)).toEqual([''])
  })
})

// The lines of text the PDF shows, read from its page streams
async function pdfLines (document: PlainDocument) {
  const pdf = await PDFDocument.load(await bytesOf(await toPdf(document)))
  const streams = pdf.context.enumerateIndirectObjects().flatMap(([, object]) =>
    (object instanceof PDFRawStream ? [strFromU8(decodePDFRawStream(object).decode(), true)] : []))
  return streams.flatMap((stream) => Array.from(stream.matchAll(/<([0-9A-F]+)> Tj/g), (m) =>
    new TextDecoder('windows-1252').decode(Buffer.from(m[1] ?? '', 'hex'))))
}

test('toEncodable keeps what the font has, drops accents it lacks and marks the rest', () => {
  const latin1 = new Set(Array.from({ length: 256 }, (_, i) => i))
  expect(toEncodable('Café\tŐrs 東京', latin1)).toBe('Café Ors ??')
})

// #295: a change to a file's line takes the line's bullet, and both files show it once
test.each(['-', '*', '•'])('a changed line keeps its "%s" in the Word file and the PDF', async (bullet) => {
  const draft = linesDraft(resumeLines(`${bullet} Built APIs on AWS\n${bullet} -5% latency`), [
    { id: 'S1', kind: 'replace', sources: ['L1'], replaces: 'L1', after: '', text: 'Built Python APIs', skills: [], why: '' }
  ])
  const resume = { title: 'Resume', paragraphs: draftParagraphs(draft) }
  const lines = [`${bullet} Built Python APIs`, `${bullet} -5% latency`]

  const xml = strFromU8(unzipSync(await bytesOf(await toDocx(resume)))['word/document.xml'] ?? new Uint8Array())
  expect(Array.from(xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g), (m) => m[1])).toEqual(lines)

  expect(await pdfLines(resume)).toEqual(lines)
})

// #299: Helvetica has no "●" or "▪"
test.each(['●', '▪', '◦', '‣', '○', '■', '□', '➢', '➤', '►', '\uf0b7'])('a line\'s own bullet %s is "•" in the PDF', async (bullet) => {
  const draft = linesDraft(resumeLines(`${bullet} Built A\n${bullet} Built B`), [])
  expect(await pdfLines({ title: 'Resume', paragraphs: draftParagraphs(draft) })).toEqual(['• Built A', '• Built B'])
  // After an indent too; inside a line it is a character like any other
  expect(await pdfLines({ title: 'Resume', paragraphs: [`  ${bullet} Go`, `Skills ${bullet} Python`] })).toEqual(['• Go', 'Skills ? Python'])
})

test('other characters in the PDF stay as they were', async () => {
  const paragraphs = ['• Café', '· Őrs', '- 東京 – A — “B” ‘C’ D’s…', '* B', '★ C', 'Zürich, naïve, €5, 2020 – 2024']
  expect(await pdfLines({ title: 'Resume', paragraphs })).toEqual(
    ['• Café', '· Ors', '- ?? – A — “B” ‘C’ D’s…', '* B', '? C', 'Zürich, naïve, €5, 2020 – 2024'])
})

// #312: characters Helvetica lacks that have a plain way to write them
test.each([
  ['a hyphen (U+2010)', 'event\u2010driven', 'event-driven'],
  ['a non-breaking hyphen (U+2011)', 'event\u2011driven', 'event-driven'],
  ['a minus (U+2212)', '\u22125% latency', '-5% latency'],
  ['a figure dash and a bar', '2020\u20122024 \u2015 now', '2020–2024 — now'],
  ['narrow and thin spaces', '40\u202f% of\u20095', '40 % of 5'],
  ['zero-width characters', '\ufeffPy\u200bth\u200don\u2060', 'Python'],
  ['soft hyphens', 'infra\u00adstructure', 'infrastructure'],
  ['arrows and comparisons', 'JS → TS, ≥ 99%, ≤ 5 ms, ≈ 3', 'JS -> TS, >= 99%, <= 5 ms, ~ 3'],
  ['primes', '5\u2032 6\u2033', '5\' 6"'],
  ['an accent apart from its letter', 'Jose\u0301 Nu\u0301n\u0303ez', 'José Núñez'],
  ['letters with a stroke', 'Łukasz Wałęsa, Đorđe', 'Lukasz Walesa, Dorde'],
  ['a ligature', 'e\ufb03cient', 'efficient']
])('%s in the PDF', async (_name, text, shown) => {
  expect(await pdfLines({ title: 'Resume', paragraphs: [text] })).toEqual([shown])
})

test('a line break inside a paragraph is one in the PDF', async () => {
  for (const lineBreak of ['\n', '\r\n', '\u2028']) {
    expect(await pdfLines({ title: 'Cover letter', paragraphs: [`First line${lineBreak}Second line`, 'Sincerely,\nAda'] }))
      .toEqual(['First line', 'Second line', 'Sincerely,', 'Ada'])
  }
  // Every line's own bullet, too
  expect(await pdfLines({ title: 'Resume', paragraphs: ['● Built A\n  ● Built B'] })).toEqual(['• Built A', '• Built B'])
})

// #347: the agent gives plain hyphens. The Word file adds none of its own, puts a change in the place
// of a line that has an odd one, and leaves the user's other lines as they wrote them
test('a keyword is found in the text of the Word file', async () => {
  const lines = resumeLines('- Built event\u2011driven APIs\n- Wrote tool\u2011calling agents')
  const draft = linesDraft(lines, [
    { id: 'S1', kind: 'replace', sources: ['L1'], replaces: 'L1', after: '', text: 'Built Python APIs, event-driven', skills: [], why: '' }
  ])
  const textOf = async (paragraphs: PlainDocument['paragraphs']) => {
    const xml = strFromU8(unzipSync(await bytesOf(await toDocx({ title: 'Resume', paragraphs })))['word/document.xml'] ?? new Uint8Array())
    return Array.from(xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g), (m) => m[1])
  }
  expect(await textOf(draftParagraphs(draft))).toEqual(['- Built Python APIs, event-driven', '- Wrote tool\u2011calling agents'])
  const letter = letterParagraphs({
    greeting: 'Dear Hiring Manager,', cover_letter: [{ text: 'I build tool-calling agents.', sources: [] }], closing: 'Sincerely,'
  })
  expect(await textOf(letter)).toContain('I build tool-calling agents.')
})

// #346
test.each([['Ada Lovelace', ['Sincerely,', 'Ada Lovelace']], ['', ['Sincerely,']]])('the letter signed "%s" in the Word file and the PDF', async (name, end) => {
  const paragraphs = letterParagraphs({
    greeting: 'Dear Hiring Manager,',
    cover_letter: [{ text: 'I build APIs.', sources: [] }],
    closing: signedClosing('Sincerely,', name)
  })
  const letter = { title: 'Cover letter', paragraphs }
  const lines = ['Dear Hiring Manager,', 'I build APIs.', ...end]

  const xml = strFromU8(unzipSync(await bytesOf(await toDocx(letter)))['word/document.xml'] ?? new Uint8Array())
  expect(Array.from(xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g), (m) => m[1])).toEqual(lines)
  expect(await pdfLines(letter)).toEqual(lines)
})

describe('toDocx', () => {
  test('makes a Word file with each paragraph and line break', async () => {
    const blob = await toDocx({ title: 'Cover letter', paragraphs: ['Dear Hiring Manager,', 'I build APIs & tools.', 'Sincerely,\nAda'] })
    expect(blob.type).toBe(MIME_TYPES.docx)

    const files = unzipSync(await bytesOf(blob))
    const xml = strFromU8(files['word/document.xml'] ?? new Uint8Array())
    const paragraphs = xml.match(/<w:p>.*?<\/w:p>|<w:p .*?<\/w:p>/g) ?? []
    expect(paragraphs).toHaveLength(3)
    expect(paragraphs.at(1)).toContain('I build APIs &amp; tools.')
    expect(paragraphs.at(2)).toMatch(/Sincerely,.*<w:br\/>.*Ada/)
    expect(strFromU8(files['docProps/core.xml'] ?? new Uint8Array())).toContain('Cover letter')
    // A letter has no headings
    expect(xml).not.toContain('<w:pStyle')
  })

  test('marks the name, the section titles and the role lines with Word heading styles, in one column', async () => {
    const files = unzipSync(await bytesOf(await toDocx(RESUME)))
    const xml = strFromU8(files['word/document.xml'] ?? new Uint8Array())
    const styled = (xml.match(/<w:p>.*?<\/w:p>|<w:p .*?<\/w:p>/g) ?? []).map((paragraph) => ({
      style: /<w:pStyle w:val="(\w+)"/.exec(paragraph)?.[1] ?? null,
      text: Array.from(paragraph.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g), (m) => m[1]).join('')
    }))
    expect(styled).toEqual([
      { style: 'Heading1', text: 'Ada Lovelace' },
      { style: null, text: 'ada@example.com' },
      { style: null, text: '' },
      { style: 'Heading2', text: 'Experience' },
      { style: 'Heading3', text: 'Backend Engineer | Initech | 2020 – 2024' },
      { style: null, text: '• Built Python APIs on AWS' },
      { style: null, text: '' },
      { style: 'Heading2', text: 'Skills' },
      { style: null, text: 'Python, AWS' }
    ])
    // ATS parsers read tables, text boxes and columns badly
    expect(xml).not.toMatch(/<w:tbl>|<w:txbxContent|<w:cols |<w:drawing|<mc:AlternateContent/)

    // The styles are Word's own, with an outline level for the navigation pane
    const styles = strFromU8(files['word/styles.xml'] ?? new Uint8Array())
    for (const [id, level] of [['Heading1', 0], ['Heading2', 1], ['Heading3', 2]] as const) {
      const style = new RegExp(`<w:style [^>]*w:styleId="${id}".*?</w:style>`, 's').exec(styles)?.[0] ?? ''
      expect(style).toContain('<w:b/>')
      expect(style).toContain(`<w:outlineLvl w:val="${level}"/>`)
    }
  })
})

describe('toPdf', () => {
  test('makes a PDF that opens, with its title', async () => {
    const blob = await toPdf({ title: 'Resume', paragraphs: ['Ada Lovelace', '', '- Built Python APIs on AWS'] })
    expect(blob.type).toBe(MIME_TYPES.pdf)

    const pdf = await PDFDocument.load(await bytesOf(blob))
    expect(pdf.getPageCount()).toBe(1)
    expect(pdf.getTitle()).toBe('Resume')
  })

  test('flows long text onto more pages, and never fails on characters Helvetica lacks', async () => {
    const paragraph = 'Built and ran Python services on AWS for a team in Zürich and 東京. '.repeat(12)
    const blob = await toPdf({ title: 'Resume', paragraphs: Array.from({ length: 12 }, () => paragraph) })

    const pdf = await PDFDocument.load(await bytesOf(blob))
    expect(pdf.getPageCount()).toBeGreaterThan(1)
  })

  describe('headings', () => {
    const dict = (pdf: PDFDocument, value: unknown) => pdf.context.lookup(value as PDFRef, PDFDict)

    // Each structure element's tag and the marked-content ids it points to, in reading order
    function structure (pdf: PDFDocument) {
      const root = dict(pdf, pdf.catalog.get(PDFName.of('StructTreeRoot')))
      const document = dict(pdf, (root.lookup(PDFName.of('K'), PDFArray)).get(0))
      const items = document.lookup(PDFName.of('K'), PDFArray).asArray().map((ref) => dict(pdf, ref))
      return items.map((item) => ({
        tag: item.lookup(PDFName.of('S'), PDFName).decodeText(),
        marks: item.lookup(PDFName.of('K'), PDFArray).asArray().map((mark) => dict(pdf, mark).lookup(PDFName.of('MCID'), PDFNumber).asNumber())
      }))
    }

    function bookmarks (pdf: PDFDocument) {
      const result: { title: string, depth: number, page: number }[] = []
      const pageRefs = pdf.getPages().map((page) => page.ref)
      const walk = (ref: unknown, depth: number) => {
        for (let current: unknown = ref; current; ) {
          const item = dict(pdf, current)
          const dest = item.lookup(PDFName.of('Dest'), PDFArray)
          result.push({
            title: item.lookup(PDFName.of('Title'), PDFHexString).decodeText(),
            depth,
            page: pageRefs.findIndex((pageRef) => pageRef === dest.get(0))
          })
          walk(item.get(PDFName.of('First')), depth + 1)
          current = item.get(PDFName.of('Next'))
        }
      }
      walk(dict(pdf, pdf.catalog.get(PDFName.of('Outlines'))).get(PDFName.of('First')), 0)
      return result
    }

    test('tags the name, section titles and role lines as headings and the rest as paragraphs', async () => {
      const pdf = await PDFDocument.load(await bytesOf(await toPdf(RESUME)))
      // The blank paragraphs are not tagged
      expect(structure(pdf).map((item) => item.tag)).toEqual(['H1', 'P', 'H2', 'H3', 'P', 'H2', 'P'])
      expect(pdf.catalog.lookup(PDFName.of('MarkInfo'), PDFDict).get(PDFName.of('Marked'))?.toString()).toBe('true')
    })

    test('has bookmarks for the headings: the name over its sections over their roles', async () => {
      const pdf = await PDFDocument.load(await bytesOf(await toPdf(RESUME)))
      expect(bookmarks(pdf)).toEqual([
        { title: 'Ada Lovelace', depth: 0, page: 0 },
        { title: 'Experience', depth: 1, page: 0 },
        { title: 'Backend Engineer | Initech | 2020 – 2024', depth: 2, page: 0 },
        { title: 'Skills', depth: 1, page: 0 }
      ])
    })

    test('a letter is tagged as paragraphs and has no bookmarks', async () => {
      const pdf = await PDFDocument.load(await bytesOf(await toPdf({ title: 'Cover letter', paragraphs: ['Dear Hiring Manager,', 'I build APIs.', 'Sincerely,\nAda'] })))
      expect(structure(pdf).map((item) => item.tag)).toEqual(['P', 'P', 'P'])
      expect(pdf.catalog.get(PDFName.of('Outlines'))).toBeUndefined()
    })

    test('a heading is not left alone at the bottom of a page, and the structure follows the pages', async () => {
      const body = Array.from({ length: 34 }, (_, i) => `Line ${i + 1}`)
      const pdf = await PDFDocument.load(await bytesOf(await toPdf({ title: 'Resume', paragraphs: [...body, { text: 'Skills', kind: 'section' }, 'Python'] })))
      expect(pdf.getPageCount()).toBe(2)
      expect(bookmarks(pdf)).toEqual([{ title: 'Skills', depth: 0, page: 1 }])
      expect(structure(pdf).at(-2)).toEqual({ tag: 'H2', marks: [0] })
    })

    test('a heading that wraps keeps every line in its tag', async () => {
      const long = 'Senior Staff Backend Engineer | A Company With A Very Long Name Indeed | Remote, Worldwide | 2019 – 2024 '.repeat(2).trim()
      const pdf = await PDFDocument.load(await bytesOf(await toPdf({ title: 'Resume', paragraphs: [{ text: long, kind: 'entry' }, 'Built things'] })))
      const [heading, line] = structure(pdf)
      const lines = heading?.marks.length ?? 0
      expect(lines).toBeGreaterThan(1)
      expect(heading?.marks).toEqual(Array.from({ length: lines }, (_, i) => i))
      expect(line).toEqual({ tag: 'P', marks: [lines] })
    })
  })
})
