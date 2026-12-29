import { describe, expect, test } from 'vitest'
import type { StructuredResume } from '@codehired/shared/api'
import type { TailorSuggestion } from '../services/agent.ts'
import {
  addOwnLine,
  chooseSuggestion,
  draftCounts,
  draftName,
  draftParagraphs,
  inResume,
  lineOrigin,
  linesDraft,
  removeLine,
  setLineText,
  structuredDraft,
  wordDiff,
  type ResumeDraft
} from './resumeDraft.ts'
import { resumeLines } from './tailorExport.ts'

const replace = (id: string, sources: string[], text: string, replaces = sources[0] ?? ''): TailorSuggestion =>
  ({ id, kind: 'replace', sources, replaces, after: '', text, skills: [], why: '' })
const add = (id: string, after: string, text: string): TailorSuggestion =>
  ({ id, kind: 'add', sources: ['A1'], replaces: '', after, text, skills: [], why: '' })
const skills = (id: string, names: string[]): TailorSuggestion =>
  ({ id, kind: 'skills', sources: ['k1'], replaces: 'k1', after: '', text: `Skills: ${names.join(', ')}`, skills: names, why: '' })

const lineOf = (draft: ResumeDraft, key: string) => {
  const found = draft.sections.flatMap((s) => s.entries.flatMap((e) => e.lines)).find((l) => l.key === key)
  if (!found) throw new Error(`no line ${key}`)
  return found
}

const FILE = [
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

describe('from the file lines', () => {
  const lines = resumeLines(FILE)

  test('is the resume as it was with no change, blank runs folded into one', () => {
    expect(draftParagraphs(linesDraft(lines, []))).toEqual([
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

  test('puts each change in place of its line, a second one to the same line and new lines after it', () => {
    const draft = linesDraft(lines, [
      replace('S1', ['L5', 'A1'], '- Built Python REST APIs on AWS'),
      replace('S2', ['L6', 'L4'], '- Led the move to Kubernetes at Initech', 'L4'),
      replace('S3', ['L5'], '- Ran Kafka consumers'),
      add('S4', 'L5', '- Wrote the runbook'),
      add('S5', 'L6', '- Ran the on-call rota')
    ])
    expect(draftParagraphs(draft)).toEqual([
      'Ada Lovelace',
      'ada@example.com | +1 555 123 4567',
      '',
      'Experience',
      // The role's line has no bullet to take
      'Led the move to Kubernetes at Initech',
      '- Built Python REST APIs on AWS',
      '- Ran Kafka consumers',
      '- Wrote the runbook',
      '',
      '- Ran the deploys',
      '- Ran the on-call rota'
    ])
    expect(lineOf(draft, 'L5').original).toBe('- Built Python APIs on AWS')
    expect(lineOf(draft, 'S3').original).toBeNull()
  })

  // #295: the agent's text comes without a bullet; one that still has it (an older agent) isn't doubled
  test.each(['- ', '* ', '• ', '•', '– '])('a change keeps its line\'s own bullet, "%s", once', (bullet) => {
    const file = resumeLines([
      'Backend Engineer, Initech',
      `${bullet}Built Python APIs on AWS`,
      `${bullet}Ran the deploys`,
      `${bullet}-5% latency on search`,
      'Skills: Python, AWS'
    ].join('\n'))
    const draft = linesDraft(file, [
      replace('S1', ['L2'], 'Built Python REST APIs on AWS'),
      replace('S2', ['L3'], `${bullet}Ran the weekly deploys`),
      replace('S3', ['L4'], '-5% search latency'),
      add('S4', 'L3', 'Wrote the runbook'),
      // Under the role's line: as the line after it
      add('S5', 'L1', 'Ran Kafka consumers'),
      replace('S6', ['L5'], 'Skills: AWS, Python'),
      add('S7', 'L5', 'Languages: Spanish')
    ])
    expect(draftParagraphs(draft)).toEqual([
      'Backend Engineer, Initech',
      `${bullet}Ran Kafka consumers`,
      `${bullet}Built Python REST APIs on AWS`,
      `${bullet}Ran the weekly deploys`,
      `${bullet}Wrote the runbook`,
      `${bullet}-5% search latency`,
      'Skills: AWS, Python',
      'Languages: Spanish'
    ])
    expect(lineOrigin(lineOf(draft, 'L2'))).toBe('suggested')
    // Turned down, the line is back as it was
    expect(lineOf(chooseSuggestion(draft, 'L4', false), 'L4').text).toBe(`${bullet}-5% latency on search`)
  })

  test('a line that starts with a minus or an asterisk of its own has no bullet to give', () => {
    const draft = linesDraft(resumeLines('-5% latency on search\n*args support in the CLI'), [
      replace('S1', ['L1'], '-5% search latency'),
      replace('S2', ['L2'], 'Added *args to the CLI')
    ])
    expect(draftParagraphs(draft)).toEqual(['-5% search latency', 'Added *args to the CLI'])
  })
})

const RESUME: StructuredResume = {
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

describe('from the structured resume', () => {
  test('each part under its heading, every kind of change in its place', () => {
    const draft = structuredDraft(RESUME, ['ada@example.com'], [
      replace('S1', ['b3', 'b2'], 'Built Python REST APIs on AWS', 'b2'),
      replace('S2', ['b4'], 'Open-source Python CLI'),
      add('S3', 'r1', 'Ran Kafka consumers at Initech'),
      add('S4', 'b2', 'Wrote the API runbook'),
      skills('S5', ['AWS', 'Python', 'Kafka'])
    ])
    expect(draftParagraphs(draft)).toEqual([
      { text: 'Ada Lovelace', kind: 'name' },
      'Backend engineer',
      'ada@example.com',
      '',
      { text: 'Summary', kind: 'section' },
      'Builds billing systems',
      '',
      { text: 'Experience', kind: 'section' },
      { text: 'Backend Engineer | Initech | 2020 – 2024', kind: 'entry' },
      '• Built Python REST APIs on AWS',
      '• Wrote the API runbook',
      '• Ran the deploys',
      '• Ran Kafka consumers at Initech',
      '',
      { text: 'Education', kind: 'section' },
      { text: 'BSc | State University | 2019', kind: 'entry' },
      '',
      { text: 'Skills', kind: 'section' },
      'AWS, Python, Kafka',
      '',
      { text: 'Projects', kind: 'section' },
      '• Open-source Python CLI'
    ])

    expect(lineOf(draft, 'k1')).toMatchObject({ original: 'Python, AWS', text: 'AWS, Python, Kafka' })
  })

  test('the parts follow the order of the file, and a resume saved without one keeps the usual order (#331)', () => {
    const titles = (order?: string[]) => draftParagraphs(structuredDraft({ ...RESUME, order }, [], []))
      .flatMap((p) => (typeof p !== 'string' && p.kind !== 'entry' ? [p.text] : []))

    expect(titles(['s1', 'experience', 'skills', 'education', 'summary']))
      .toEqual(['Ada Lovelace', 'Projects', 'Experience', 'Skills', 'Education', 'Summary'])
    expect(titles()).toEqual(['Ada Lovelace', 'Summary', 'Experience', 'Education', 'Skills', 'Projects'])
  })

  test("a project's title line reads as a heading over its bullets, also when a change rewords it", () => {
    const projects = {
      ...RESUME,
      sections: [{
        id: 's1',
        heading: 'Projects',
        items: [
          { id: 'b4', text: 'Pantry | Python, React', title: true },
          { id: 'b5', text: 'Built the API' },
          { id: 'b6', text: 'Recipe Box | Go', title: true },
          { id: 'b7', text: 'Planned meals' }
        ]
      }]
    }
    const draft = structuredDraft(projects, [], [
      replace('S1', ['b6'], 'Recipe Box | Go, SQL'),
      replace('S2', ['b5'], 'Built the REST API'),
      add('S3', 'b5', 'Wrote 41 tests')
    ])
    expect(draftParagraphs(draft).slice(-6)).toEqual([
      { text: 'Projects', kind: 'section' },
      { text: 'Pantry | Python, React', kind: 'entry' },
      '• Built the REST API',
      '• Wrote 41 tests',
      { text: 'Recipe Box | Go, SQL', kind: 'entry' },
      '• Planned meals'
    ])
  })

  test('a skills list from a change when the resume has none; nothing at all without one', () => {
    const none = { ...RESUME, skills: [] }
    expect(draftParagraphs(structuredDraft(none, [], []))).not.toContain('Skills')
    expect(draftParagraphs(structuredDraft(none, [], [skills('S1', ['Kafka'])]))).toContain('Kafka')
  })

  test('a change whose place is gone is left out', () => {
    const draft = structuredDraft(RESUME, [], [replace('S1', ['b9'], 'x'), add('S2', 'r9', 'y')])
    expect(draftParagraphs(draft)).toEqual(draftParagraphs(structuredDraft(RESUME, [], [])))
  })
})

describe('editing', () => {
  const start = () => structuredDraft(RESUME, [], [
    replace('S1', ['b2'], 'Built Python REST APIs on AWS'),
    add('S2', 'r1', 'Ran Kafka consumers')
  ])

  test('a change in place is checked; the original back, or a new line turned down, is not in the download', () => {
    let draft = start()
    expect(lineOrigin(lineOf(draft, 'b2'))).toBe('suggested')
    expect(draftCounts(draft)).toEqual({ suggested: 2, yours: 0 })

    draft = chooseSuggestion(draft, 'b2', false)
    draft = chooseSuggestion(draft, 'S2', false)
    expect(lineOf(draft, 'b2')).toMatchObject({ text: 'Built Python APIs on AWS', useSuggestion: false })
    expect(lineOrigin(lineOf(draft, 'b2'))).toBe('resume')
    expect(inResume(lineOf(draft, 'S2'))).toBe(false)
    expect(draftParagraphs(draft)).not.toContain('• Ran Kafka consumers')
    expect(draftCounts(draft)).toEqual({ suggested: 0, yours: 0 })
  })

  test("an edited line is the user's, and choosing again drops the edit", () => {
    let draft = setLineText(start(), 'b2', 'Built Python REST APIs on AWS for billing')
    expect(lineOrigin(lineOf(draft, 'b2'))).toBe('edited')
    expect(draftCounts(draft)).toEqual({ suggested: 1, yours: 1 })
    expect(draftParagraphs(draft)).toContain('• Built Python REST APIs on AWS for billing')

    // Typed back to what it was: not an edit
    draft = setLineText(draft, 'b2', 'Built Python REST APIs on AWS')
    expect(lineOrigin(lineOf(draft, 'b2'))).toBe('suggested')

    draft = chooseSuggestion(setLineText(draft, 'b2', 'Mine'), 'b2', false)
    expect(lineOf(draft, 'b2').text).toBe('Built Python APIs on AWS')
  })

  test("removing takes a line out and back in; the user's own line is deleted", () => {
    let draft = removeLine(start(), 'b3')
    expect(draftParagraphs(draft)).not.toContain('• Ran the deploys')
    draft = removeLine(draft, 'b3', false)
    expect(draftParagraphs(draft)).toContain('• Ran the deploys')

    const [added, key] = addOwnLine(draft, 'r1')
    expect(key).toBe('u1')
    expect(lineOrigin(lineOf(added, key))).toBe('yours')
    // Empty, it isn't downloaded
    expect(draftParagraphs(added)).toEqual(draftParagraphs(draft))
    const typed = setLineText(added, key, 'Mentored two interns')
    const out = draftParagraphs(typed)
    // Last under the role, after the new line that was already there
    expect(out.indexOf('• Mentored two interns')).toBe(out.indexOf('• Ran the deploys') + 2)
    expect(draftCounts(typed).yours).toBe(1)
    expect(removeLine(typed, key).sections.flatMap((s) => s.entries.flatMap((e) => e.lines)).some((l) => l.key === key)).toBe(false)
  })

  test('a section with every line removed is left out; a role keeps its heading', () => {
    let draft = removeLine(structuredDraft(RESUME, [], []), 'b4')
    draft = removeLine(removeLine(draft, 'b2'), 'b3')
    const paragraphs = draftParagraphs(draft)
    expect(paragraphs).not.toContainEqual({ text: 'Projects', kind: 'section' })
    expect(paragraphs).toContainEqual({ text: 'Backend Engineer | Initech | 2020 – 2024', kind: 'entry' })
  })
})

test('wordDiff marks the words removed and added', () => {
  expect(wordDiff('Built Python APIs on AWS', 'Built Python REST APIs on AWS Lambda')).toEqual([
    { text: 'Built Python ', change: 'same' },
    { text: 'REST ', change: 'added' },
    { text: 'APIs on AWS', change: 'same' },
    { text: ' Lambda', change: 'added' }
  ])
  expect(wordDiff('Ran the deploys', '')).toEqual([{ text: 'Ran the deploys', change: 'removed' }])
  // Names line up rather than the commas between them
  expect(wordDiff('Python, AWS', 'AWS, Python')).toEqual([
    { text: 'AWS, ', change: 'added' },
    { text: 'Python', change: 'same' },
    { text: ', AWS', change: 'removed' }
  ])
})

describe('draftName: who signs the cover letter (#346)', () => {
  const resume: StructuredResume = { name: ' Ada Lovelace ', headline: 'Backend engineer', summary: [], experience: [], education: [], skills: [], sections: [] }

  test("the reviewed resume's name, as the user has it now", () => {
    const draft = structuredDraft(resume, ['ada@example.com'], [])
    expect(draftName(draft)).toBe('Ada Lovelace')
    expect(draftName(setLineText(draft, 'name', 'Ada King'))).toBe('Ada King')
    expect(draftName(removeLine(draft, 'name'))).toBe('')
  })

  test('a reviewed resume with no name has none, whatever its next line says', () => {
    expect(draftName(structuredDraft({ ...resume, name: ' ', headline: 'Grace Fictional' }, [], []))).toBe('')
  })

  test("the file's first line, only when it is a name", () => {
    expect(draftName(linesDraft(resumeLines('\nAda Lovelace\nada@example.com'), []))).toBe('Ada Lovelace')
    expect(draftName(linesDraft(resumeLines('Backend Engineer\nAda Lovelace'), []))).toBe('')
    const draft = linesDraft(resumeLines('Ada Lovelace\nInitech Labs'), [])
    expect(draftName(removeLine(draft, 'L1'))).toBe('')
    expect(draftName({ sections: [] })).toBe('')
  })
})
