// @vitest-environment node
// pdf-lib and docx check their buffers against Node's own Uint8Array, which jsdom replaces
import { strFromU8, unzipSync } from 'fflate'
import { PDFDocument } from 'pdf-lib'
import { describe, expect, test } from 'vitest'
import { MIME_TYPES, toDocx, toEncodable, toPdf, wrapLine } from './documents.ts'

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())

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

test('toEncodable keeps what the font has, drops accents it lacks and marks the rest', () => {
  const latin1 = new Set(Array.from({ length: 256 }, (_, i) => i))
  expect(toEncodable('Café\tŐrs 東京', latin1)).toBe('Café Ors ??')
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
})
