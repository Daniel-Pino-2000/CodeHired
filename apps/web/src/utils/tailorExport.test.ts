import { describe, expect, test } from 'vitest'
import type { ReviewedResume } from '@codehired/shared/api'
import type { TailorSuggestion } from '../services/agent.ts'
import {
  contactLines,
  joinWrapped,
  letterParagraphs,
  matchesReviewed,
  matchesSources,
  nameInLine,
  resumeLines,
  signedClosing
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
  ({ id, kind: 'replace', sources, replaces, after: '', text, skills: [], why: '' })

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

describe('a bullet the file wraps (#318)', () => {
  const lines = resumeLines('LeaseLens | Python\n• Built an assistant that quotes the\nclause behind each answer\n• Wrote the evals')
  const wrapped = { id: 'L2', kind: 'resume', text: '• Built an assistant that quotes the clause behind each answer', lines: ['L2', 'L3'] } as const
  const source = { ...wrapped, lines: [...wrapped.lines] }

  test('matches all the lines it is on', () => {
    expect(matchesSources(lines, [source])).toBe(true)
    expect(matchesSources(lines, [{ ...source, lines: ['L2', 'L4'] }])).toBe(false)
    expect(matchesSources(lines, [{ ...source, lines: ['L2', 'L9'] }])).toBe(false)
  })

  test('is joined with no space inside a word split at its hyphen (#394)', () => {
    const join = (above: string, below: string) => {
      const source = { id: 'L1', kind: 'resume' as const, text: '', lines: ['L1', 'L2'] }
      return joinWrapped(resumeLines(`${above}\n${below}`), { sources: [source], suggestions: [suggestion('S1', ['L1'], 'New')] })[0]?.text
    }
    expect(join('• Designed and co-', 'developed the planner')).toBe('• Designed and co-developed the planner')
    expect(join('• A 24-', 'hour rota')).toBe('• A 24-hour rota')
    expect(join('• Built the front-', 'and back-end')).toBe('• Built the front- and back-end')
    expect(join('• A new tool -', 'used daily')).toBe('• A new tool - used daily')
    expect(join('• Led it 2019-', 'present')).toBe('• Led it 2019- present')
  })

  test('matches a result made before and after the space went (#394)', () => {
    const split = resumeLines('• Designed and co-\ndeveloped the planner')
    const from = (text: string) => [{ id: 'L1', kind: 'resume' as const, text, lines: ['L1', 'L2'] }]
    expect(matchesSources(split, from('• Designed and co-developed the planner'))).toBe(true)
    expect(matchesSources(split, from('• Designed and co- developed the planner'))).toBe(true)
    expect(matchesSources(split, from('• Designed and codeveloped the planner'))).toBe(false)
  })

  test('is one line when a change replaces it or follows it, and stays wrapped otherwise', () => {
    const joined = [
      { id: 'L1', text: 'LeaseLens | Python' },
      { id: 'L2', text: '• Built an assistant that quotes the clause behind each answer' },
      { id: 'L4', text: '• Wrote the evals' }
    ]
    const replaces = suggestion('S1', ['L2'], 'Built a RAG assistant')
    expect(joinWrapped(lines, { sources: [source], suggestions: [replaces] })).toEqual(joined)
    expect(joinWrapped(lines, { sources: [source], suggestions: [{ ...replaces, kind: 'add', replaces: '', after: 'L2' }] })).toEqual(joined)
    expect(joinWrapped(lines, { sources: [source], suggestions: [suggestion('S1', ['L4'], 'Wrote evals')] })).toEqual(lines)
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

test('letterParagraphs: greeting, paragraphs and closing, empty parts left out', () => {
  const result = {
    greeting: 'Dear Hiring Manager,',
    cover_letter: [{ text: 'First.', sources: [] }, { text: ' ', sources: [] }],
    closing: 'Sincerely,\nAda'
  }
  expect(letterParagraphs(result)).toEqual(['Dear Hiring Manager,', 'First.', 'Sincerely,\nAda'])
})

test('signedClosing: the name on the next line, and nothing added without one (#346)', () => {
  expect(signedClosing('Sincerely,', 'Ada Lovelace')).toBe('Sincerely,\nAda Lovelace')
  expect(signedClosing('Sincerely,', '')).toBe('Sincerely,')
  expect(signedClosing('Sincerely,', '  ')).toBe('Sincerely,')
})

describe("nameInLine: the name on a file's first line (#346)", () => {
  test.each([
    ['Ada Lovelace', 'Ada Lovelace'],
    ['ADA LOVELACE', 'ADA LOVELACE'],
    ['Ada B. Lovelace', 'Ada B. Lovelace'],
    ['J.R. Hartwell', 'J.R. Hartwell'],
    ["Siobhán O'Fictional-Smythe", "Siobhán O'Fictional-Smythe"],
    ['Joana de la Torre', 'Joana de la Torre'],
    ['Lars van der Berg', 'Lars van der Berg'],
    ['Ada Lovelace, PhD', 'Ada Lovelace'],
    ['Ada Lovelace | ada@example.com | +1 555 123 4567', 'Ada Lovelace'],
    ['Ada Lovelace ada@example.com', 'Ada Lovelace'],
    ['Ada Lovelace (555) 123-4567', 'Ada Lovelace'],
    ['Ada Lovelace linkedin.com/in/ada', 'Ada Lovelace'],
    ['Ada Lovelace – Backend Engineer', 'Ada Lovelace'],
    ['Ada Lovelace, Backend Engineer', 'Ada Lovelace'],
    ['Ada Lovelace | Austin, TX', 'Ada Lovelace']
  ])('%s', (line, name) => {
    expect(nameInLine(line)).toBe(name)
  })

  test.each([
    '', 'Resume', 'RESUME', 'Curriculum Vitae', 'Résumé of Ada Lovelace', 'Professional Summary', 'Work Experience',
    'Backend Engineer', 'Senior Software Developer', 'Full-Stack Developer', 'Frontend Lead', 'Data Scientist | Python', 'Machine Learning',
    'ada@example.com', 'Ada', 'ada lovelace', '+1 555 123 4567', 'linkedin.com/in/ada', 'https://example.com/Ada',
    'Austin, TX', 'New York, NY', 'New York', 'Cedar Rapids, IA 52401', 'State University', 'Initech Inc.',
    'Backend Engineer, Initech, 2020 - 2024', '- Built Python APIs on AWS', '• Ada Lovelace', 'I build APIs for a living'
  ])('no clear name: %s', (line) => {
    expect(nameInLine(line)).toBe('')
  })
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

  test('matchesReviewed: a new line needs the line or header it follows; the skills list is always there', () => {
    const add = (after: string): TailorSuggestion => ({ ...suggestion('S1', ['A1'], 'Ran Kafka', ''), kind: 'add', after })
    const skills: TailorSuggestion = { ...suggestion('S2', ['k1'], 'Skills: AWS', 'k1'), kind: 'skills', skills: ['AWS'] }
    const result = (suggestions: TailorSuggestion[]) => ({ resume_reviewed_at: REVIEWED.reviewedAt, suggestions })
    expect(matchesReviewed(REVIEWED, result([add('b2'), add('r1'), add('s1'), skills]))).toBe(true)
    expect(matchesReviewed(REVIEWED, result([add('r9')]))).toBe(false)
    expect(matchesReviewed(REVIEWED, result([add('')]))).toBe(false)
  })

  test('contactLines: the top lines with an email, a link or a phone number, without the name', () => {
    const text = 'Ada Lovelace | ada@example.com\nlinkedin.com/in/ada  ·  +1 (555) 123-4567\nBackend Engineer, 2020 - 2024\n- Built APIs'
    expect(contactLines(text, 'Ada Lovelace')).toEqual(['ada@example.com', 'linkedin.com/in/ada · +1 (555) 123-4567'])
  })

  test.each([
    'BS CS, State University, 2013 2017',
    '2013 2017 Mobile Developer',
    'Engineer, T-Mobile 2013 2017',
    'Analyst, Washington, D.C. 2013 2017',
    'Analyst, Washington, D.C. 2013-2017',
    'Backend Engineer, 2020-2024',
    'Engineer, Acme, 2013-2017.',
    'Engineer, Acme, 2013 2017.',
    'Engineer, Acme, 2013-2017. 3 projects',
    'Engineer, Acme, 2013 2017. 3 projects',
    'Engineer, Acme, 2013-2017 (3 years)',
    'Published on 2024-03-15.',
    'Tested on Ubuntu 20.04 22.04.',
    'Processed 1234567.8 rows'
  ])('contactLines: years, dates and decimals are no phone number: %s', (line) => {
    expect(contactLines(line, 'Ada Lovelace')).toEqual([])
  })

  test.each([
    'Tel: 2013 2017',
    'Tel: 2013-2017',
    '2013 2017 (mobile)',
    '+852 2013 2017',
    '852 / 2013 2017',
    '(2013) 2017',
    '2017 2013',
    '2345 6789',
    '2013 2017 | +1 (555) 123-4567',
    // Whatever stands next to it (#343)
    'Call 555-123-4567.',
    'Call 555 123 4567...',
    'Call +1 (555) 123-4567.Next',
    'Call 555-123-4567x12',
    'Call 555-1234 ext. 12.',
    'Call +44 20 7946 0958.',
    '555-123-4567Email',
    'phone555-123-4567',
    '555–123–4567',
    '555 - 123 - 4567',
    '555/123-4567'
  ])('contactLines: a phone number that looks like years stays one: %s', (line) => {
    expect(contactLines(line, 'Ada Lovelace')).toEqual([line])
  })
})
