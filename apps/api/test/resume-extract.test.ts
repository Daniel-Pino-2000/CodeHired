import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { attachmentHeader, cleanFileName } from '../src/controllers/resume.js'
import { DOCX, extractResumeText, MAX_RESUME_TEXT_CHARS, PDF, sniffResumeType, UnreadableResumeError } from '../src/resume/extract.js'
import { makeDocx, makePdf, paragraph, PNG } from './resume-files.js'

describe('sniffResumeType', () => {
  test('tells a PDF and a DOCX by their first bytes, and nothing else', () => {
    assert.equal(sniffResumeType(makePdf(['Ana'])), PDF)
    assert.equal(sniffResumeType(makeDocx(paragraph('Ana'))), DOCX)
    assert.equal(sniffResumeType(PNG), null)
    assert.equal(sniffResumeType(strToU8('Ana Smith, React developer')), null)
    assert.equal(sniffResumeType(new Uint8Array()), null)
  })
})

describe('extractResumeText', () => {
  test('reads the text of a PDF, a line per line', async () => {
    const result = await extractResumeText(makePdf(['Ana Smith', 'Frontend developer (React, TypeScript)']))

    assert.equal(result.contentType, PDF)
    assert.equal(result.text, 'Ana Smith\nFrontend developer (React, TypeScript)')
    assert.equal(result.truncated, false)
  })

  test('reads the paragraphs of a DOCX, with tabs, breaks and entities, without field codes', async () => {
    const body = paragraph('Ana Smith') +
      '<w:p><w:r><w:t>Skills:</w:t><w:tab/><w:t>React &amp; Node.js</w:t><w:br/><w:t>C&#x23; &lt;3</w:t></w:r></w:p>' +
      '<w:p><w:r><w:instrText> HYPERLINK "https://evil.example" </w:instrText><w:t>Portfolio</w:t></w:r></w:p>' +
      '<w:p><w:del><w:r><w:delText>Deleted line</w:delText></w:r></w:del></w:p>'

    const result = await extractResumeText(makeDocx(body))

    assert.equal(result.contentType, DOCX)
    assert.equal(result.text, 'Ana Smith\nSkills: React & Node.js\nC# <3\nPortfolio')
  })

  test('caps the text and says so', async () => {
    const long = 'React developer '.repeat(MAX_RESUME_TEXT_CHARS / 8)

    const result = await extractResumeText(makeDocx(paragraph(long)))

    assert.equal(result.truncated, true)
    assert.ok(result.text.length <= MAX_RESUME_TEXT_CHARS)
  })

  test('refuses files that are neither type, whatever their name', async () => {
    await assert.rejects(extractResumeText(PNG), UnreadableResumeError)
    await assert.rejects(extractResumeText(strToU8('plain text')), UnreadableResumeError)
  })

  test('refuses a ZIP that is not a Word document, and a damaged one', async () => {
    const spreadsheet = zipSync({ 'xl/workbook.xml': strToU8('<workbook/>') })
    await assert.rejects(extractResumeText(spreadsheet), UnreadableResumeError)
    await assert.rejects(extractResumeText(makeDocx(paragraph('Ana')).slice(0, 40)), UnreadableResumeError)
  })

  test('refuses a damaged PDF', async () => {
    await assert.rejects(extractResumeText(strToU8('%PDF-1.4\nnot really a pdf')), UnreadableResumeError)
  })
})

describe('file names', () => {
  test('keep the name without folders or control characters, with the real extension', () => {
    assert.equal(cleanFileName('C:\\Users\\ana\\Ana Smith CV.pdf', 'pdf'), 'Ana Smith CV.pdf')
    assert.equal(cleanFileName('../../etc/passwd', 'pdf'), 'passwd.pdf')
    assert.equal(cleanFileName('resume.pdf', 'docx'), 'resume.docx')
    assert.equal(cleanFileName('"\u0007.pdf', 'pdf'), 'resume.pdf')
  })

  test('download as an attachment, with a plain ASCII fallback', () => {
    assert.equal(
      attachmentHeader('José "CV".pdf'),
      'attachment; filename="Jos_ _CV_.pdf"; filename*=UTF-8\'\'Jos%C3%A9%20%22CV%22.pdf'
    )
  })
})
