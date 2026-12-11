import { describe, expect, test } from 'vitest'
import type { TailorSuggestion } from '../services/agent.ts'
import { letterParagraphs, matchesSources, replacedLine, resumeLines, tailoredResume } from './tailorExport.ts'

const RESUME = [
  'Ada Lovelace',
  'ada@example.com  |  +1 555 123 4567',
  '',
  '<<<SECTION>>> Experience',
  'Backend Engineer, Initech, 2020 - 2024',
  '- Built Python APIs on AWS',
  '',
  '',
  '- Ran   the deploys'
].join('\r\n')

const suggestion = (id: string, sources: string[], text: string): TailorSuggestion => ({ id, sources, text, why: '' })

describe('resumeLines', () => {
  test('numbers the non-empty lines like the agent, markers out and whitespace collapsed', () => {
    expect(resumeLines(RESUME).filter((line) => line.id)).toEqual([
      { id: 'L1', text: 'Ada Lovelace' },
      { id: 'L2', text: 'ada@example.com | +1 555 123 4567' },
      { id: 'L3', text: 'Experience' },
      { id: 'L4', text: 'Backend Engineer, Initech, 2020 - 2024' },
      { id: 'L5', text: '- Built Python APIs on AWS' },
      { id: 'L6', text: '- Ran the deploys' }
    ])
  })

  test("splits on every break Python's splitlines() knows", () => {
    expect(resumeLines('a b\fc\rd').map((line) => line.id)).toEqual(['L1', 'L2', 'L3', 'L4'])
  })

  test('a line that is only a marker counts as blank', () => {
    expect(resumeLines('<<<RESUME>>>\nAda').filter((line) => line.id)).toEqual([{ id: 'L1', text: 'Ada' }])
  })

  test('numbers the first 120 lines only', () => {
    const lines = resumeLines(Array.from({ length: 125 }, (_, i) => `line ${i}`).join('\n'))
    expect(lines.at(119)?.id).toBe('L120')
    expect(lines.at(120)).toEqual({ id: null, text: 'line 120' })
  })
})

describe('matchesSources', () => {
  const lines = resumeLines(RESUME)

  test('matches the redacted lines the agent cited', () => {
    expect(matchesSources(lines, [
      { id: 'L2', kind: 'resume', text: '[email] | [phone]' },
      { id: 'L5', kind: 'resume', text: '- Built Python APIs on AWS' },
      { id: 'A1', kind: 'answer', text: 'Kafka: yes' }
    ])).toBe(true)
  })

  test('fails when a cited line reads differently or is missing', () => {
    expect(matchesSources(lines, [{ id: 'L5', kind: 'resume', text: '- Built Go APIs on AWS' }])).toBe(false)
    expect(matchesSources(lines, [{ id: 'L5', kind: 'resume', text: '- Built Python APIs' }])).toBe(false)
    expect(matchesSources(lines, [{ id: 'L9', kind: 'resume', text: 'Ada Lovelace' }])).toBe(false)
  })

  test('matches a line the agent cut to 500 characters by its start', () => {
    const long = 'x'.repeat(600)
    expect(matchesSources(resumeLines(long), [{ id: 'L1', kind: 'resume', text: 'x'.repeat(500) }])).toBe(true)
  })

  test("treats the source's text literally", () => {
    expect(matchesSources(resumeLines('C++ (a.b)'), [{ id: 'L1', kind: 'resume', text: 'C++ (a.b)' }])).toBe(true)
    expect(matchesSources(resumeLines('Cxx (aXb)'), [{ id: 'L1', kind: 'resume', text: 'C.. (a.b)' }])).toBe(false)
  })
})

describe('replacedLine', () => {
  test('is the first resume line the suggestion cites', () => {
    expect(replacedLine(suggestion('S1', ['A1', 'L12', 'L5'], 'x'))).toBe('L5')
    expect(replacedLine(suggestion('S1', ['A1'], 'x'))).toBeNull()
  })
})

describe('tailoredResume', () => {
  const lines = resumeLines(RESUME)

  test('is the resume as it was with no change accepted, blank runs folded into one', () => {
    expect(tailoredResume(lines, [])).toEqual([
      'Ada Lovelace',
      'ada@example.com | +1 555 123 4567',
      '',
      'Experience',
      'Backend Engineer, Initech, 2020 - 2024',
      '- Built Python APIs on AWS',
      '',
      '- Ran the deploys'
    ])
  })

  test('puts each accepted change in place of its line, keeping the lines it only cites', () => {
    const result = tailoredResume(lines, [
      suggestion('S1', ['L5', 'A1'], '- Built Python REST APIs on AWS'),
      suggestion('S2', ['L6', 'L4'], '- Led the move to Kubernetes at Initech'),
      suggestion('S3', ['L5'], '- Ran Kafka consumers')
    ])
    expect(result).toEqual([
      'Ada Lovelace',
      'ada@example.com | +1 555 123 4567',
      '',
      'Experience',
      '- Led the move to Kubernetes at Initech',
      '- Built Python REST APIs on AWS',
      '- Ran Kafka consumers',
      '',
      '- Ran the deploys'
    ])
  })
})

test('letterParagraphs: greeting, paragraphs and closing, empty parts left out', () => {
  const result = {
    greeting: 'Dear Hiring Manager,',
    cover_letter: [{ text: 'First.', sources: [] }, { text: ' ', sources: [] }],
    closing: 'Sincerely,\nAda'
  }
  expect(letterParagraphs(result)).toEqual(['Dear Hiring Manager,', 'First.', 'Sincerely,\nAda'])
})
