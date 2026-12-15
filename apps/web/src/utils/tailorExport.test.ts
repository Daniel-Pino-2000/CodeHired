import { describe, expect, test } from 'vitest'
import type { ReviewedResume } from '@codehired/shared/api'
import type { TailorSuggestion } from '../services/agent.ts'
import {
  contactLines,
  letterParagraphs,
  matchesReviewed,
  matchesSources,
  resumeLines,
  structuredResume,
  tailoredResume
} from './tailorExport.ts'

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

// `replaces` is the first line it cites, as the agent picks it
const suggestion = (id: string, sources: string[], text: string, replaces = sources[0] ?? ''): TailorSuggestion =>
  ({ id, sources, replaces, text, why: '' })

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
      suggestion('S2', ['L6', 'L4'], '- Led the move to Kubernetes at Initech', 'L4'),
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

const REVIEWED: ReviewedResume = {
  uploadedAt: '2026-12-01T09:00:00Z',
  reviewedAt: '2026-12-02T09:00:00Z',
  resume: {
    name: 'Ada Lovelace',
    headline: 'Backend engineer',
    summary: [{ id: 'b1', text: 'Builds billing systems' }],
    experience: [{
      id: 'r1',
      title: 'Backend Engineer',
      company: 'Initech',
      location: '',
      start: '2020',
      end: '2024',
      bullets: [{ id: 'b2', text: 'Built Python APIs on AWS' }, { id: 'b3', text: 'Ran the deploys' }]
    }],
    education: [{ id: 'e1', school: 'State University', degree: 'BSc', start: '', end: '2019', details: [] }],
    skills: ['Python', 'AWS'],
    sections: [{ id: 's1', heading: 'Projects', items: [{ id: 'b4', text: 'Open-source CLI' }] }]
  }
}

describe('from the structured resume', () => {
  test('matchesReviewed: the same review, and every replaced line still there', () => {
    const result = { resume_reviewed_at: REVIEWED.reviewedAt, suggestions: [suggestion('S1', ['b2', 'r1'], 'x')] }
    expect(matchesReviewed(REVIEWED, result)).toBe(true)
    expect(matchesReviewed({ ...REVIEWED, reviewedAt: '2026-12-03T09:00:00Z' }, result)).toBe(false)
    expect(matchesReviewed(REVIEWED, { ...result, suggestions: [suggestion('S1', ['b9'], 'x')] })).toBe(false)
  })

  test('contactLines: the top lines with an email, a link or a phone number, without the name', () => {
    const text = 'Ada Lovelace | ada@example.com\nlinkedin.com/in/ada  ·  +1 (555) 123-4567\nBackend Engineer, 2020 - 2024\n- Built APIs'
    expect(contactLines(text, 'Ada Lovelace')).toEqual(['ada@example.com', 'linkedin.com/in/ada · +1 (555) 123-4567'])
  })

  test('structuredResume: each part under its heading, changes in place of the lines they replace', () => {
    const changes = [
      suggestion('S1', ['b3', 'b2'], 'Built Python REST APIs on AWS', 'b2'),
      suggestion('S2', ['b4'], 'Open-source Python CLI')
    ]
    expect(structuredResume(REVIEWED.resume, ['ada@example.com'], changes)).toEqual([
      'Ada Lovelace',
      'Backend engineer',
      'ada@example.com',
      '',
      'Summary',
      'Builds billing systems',
      '',
      'Experience',
      'Backend Engineer | Initech | 2020 – 2024',
      '• Built Python REST APIs on AWS',
      '• Ran the deploys',
      '',
      'Education',
      'BSc | State University | 2019',
      '',
      'Skills',
      'Python, AWS',
      '',
      'Projects',
      '• Open-source Python CLI'
    ])
  })
})
