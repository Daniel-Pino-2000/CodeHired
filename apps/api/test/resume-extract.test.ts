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

  describe('the bullets of a DOCX (#317)', () => {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    const item = (text: string, properties: string) =>
      `<w:p><w:pPr>${properties}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
    const inList = (numId: number, level = 0) => `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`
    // List 1 has bullets, then letters on its second level; list 2 has numbers; list 3 is list 2
    // with its first level changed to bullets
    const numbering = strToU8(`<w:numbering ${W}>` +
      '<w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum>' +
      '<w:abstractNum w:abstractNumId="8"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="7"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="8"/></w:num>' +
      '<w:num w:numId="3"><w:abstractNumId w:val="8"/><w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:lvlOverride></w:num>' +
      '</w:numbering>')
    const styles = strToU8(`<w:styles ${W}>` +
      '<w:style w:styleId="Aufzhlung"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>' +
      '<w:style w:styleId="Eigene"><w:name w:val="My bullets"/><w:basedOn w:val="Aufzhlung"/></w:style>' +
      '<w:style w:styleId="Berschrift1"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>' +
      '</w:styles>')
    const read = async (body: string, parts: Record<string, Uint8Array> = { 'word/numbering.xml': numbering, 'word/styles.xml': styles }) =>
      (await extractResumeText(makeDocx(body, parts))).text

    test('each list bullet keeps its mark, as in a PDF\'s text', async () => {
      const text = await read(
        paragraph('Pantry | Python, React') + item('Built the API', inList(1)) + item('Wrote &lt;41&gt; tests', inList(3)) +
        paragraph('Recipe Box') + item('Planned meals', '<w:pStyle w:val="Eigene"/>')
      )
      assert.equal(text, 'Pantry | Python, React\n• Built the API\n• Wrote <41> tests\nRecipe Box\n• Planned meals')
    })

    test('a numbered list, a heading and a paragraph taken out of its list have none', async () => {
      const text = await read(
        item('First', inList(2)) + item('Lettered', inList(1, 1)) +
        item('EXPERIENCE', '<w:pStyle w:val="Berschrift1"/>') +
        item('Plain', `<w:pStyle w:val="Aufzhlung"/>${inList(0)}`) +
        item('Was a bullet', `<w:pPrChange w:id="1"><w:pPr>${inList(1)}</w:pPr></w:pPrChange>`)
      )
      assert.equal(text, 'First\nLettered\nEXPERIENCE\nPlain\nWas a bullet')
    })

    test('an empty bullet leaves no line, and one also typed by hand is not doubled', async () => {
      const text = await read(paragraph('Ana') + item(' ', inList(1)) + item('• Typed too', inList(1)) + item('- Dashed', inList(1)) + item('-5% latency', inList(1)))
      assert.equal(text, 'Ana\n\n• Typed too\n- Dashed\n• -5% latency')
    })

    test('a list the file says nothing of is taken as bullets', async () => {
      assert.equal(await read(item('Built the API', inList(4)), {}), '• Built the API')
    })

    test('a crafted file of open tags is read in time with its size', async () => {
      const started = performance.now()
      await read(paragraph('Ana') + '<w:pPr><w:numId w:val="1"/>'.repeat(100_000), {})
      assert.ok(performance.now() - started < 5_000)
    })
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
