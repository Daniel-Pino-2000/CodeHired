import type { StructuredResume } from '@codehired/shared/api'
import { describe, expect, test } from 'vitest'
import { stillUnplaced } from './unplacedLines.ts'

const ROLE = { id: 'r1', title: 'Backend Engineer', company: '', location: '', start: '', end: '', bullets: [{ id: 'b1', text: 'Built Python APIs' }] }
const READ: StructuredResume = {
  name: 'Ana Smith',
  headline: '',
  summary: [],
  experience: [ROLE],
  education: [],
  skills: ['Django'],
  sections: [{ id: 's1', heading: 'Projects', items: [{ id: 'b2', text: 'Pantry' }] }]
}
const withItems = (...texts: string[]): StructuredResume => ({
  ...READ,
  sections: [{ ...READ.sections[0]!, items: [...READ.sections[0]!.items, ...texts.map((text, n) => ({ id: `b${n + 10}`, text }))] }]
})

describe('stillUnplaced', () => {
  test('a line leaves once it is in the resume, whatever its case and punctuation', () => {
    const lines = ['Built the meal planner.', 'Wrote the import']
    expect(stillUnplaced(lines, READ, READ)).toEqual(lines)
    expect(stillUnplaced(lines, READ, withItems('built the meal  planner'))).toEqual(['Wrote the import'])
    expect(stillUnplaced(lines, READ, withItems('Built the meal planner. Wrote the import'))).toEqual([])
    expect(stillUnplaced(lines, READ, withItems('Built the meal'))).toEqual(lines)
  })

  test('a line the reading already had somewhere else stays until it is added', () => {
    expect(stillUnplaced(['Python'], READ, READ)).toEqual(['Python'])
    expect(stillUnplaced(['Python'], READ, { ...READ, skills: ['Django', 'Python'] })).toEqual([])
  })

  test('a line the resume has twice leaves once for each time it is added', () => {
    const twice = ['Wrote the tests', 'Wrote the tests']
    expect(stillUnplaced(twice, READ, withItems('Wrote the tests'))).toEqual(['Wrote the tests'])
    expect(stillUnplaced(twice, READ, withItems('Wrote the tests', 'Wrote the tests'))).toEqual([])
  })

  test('a header line leaves when its parts are in the fields of one role', () => {
    const line = 'Backend Engineer, Initech, 2020 – 2024'
    const role = { ...ROLE, company: 'Initech', start: '2020' }
    expect(stillUnplaced([line], READ, { ...READ, experience: [role] })).toEqual([line])
    expect(stillUnplaced([line], READ, { ...READ, experience: [{ ...role, end: '2024' }] })).toEqual([])
  })

  test('a skills line leaves when each of its skills is listed', () => {
    const line = 'Cloud: AWS, LLM APIs (Groq, Ollama)'
    expect(stillUnplaced([line], READ, { ...READ, skills: ['AWS'] })).toEqual([line])
    expect(stillUnplaced([line], READ, { ...READ, skills: ['AWS', 'LLM APIs (Groq, Ollama)'] })).toEqual([])
  })
})
