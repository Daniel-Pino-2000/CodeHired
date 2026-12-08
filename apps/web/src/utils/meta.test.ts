import { describe, expect, test } from 'vitest'
import { clip, DESCRIPTION_MAX, jobDescription } from './meta.ts'

const JOB = {
  company: 'Acme',
  location: 'Austin, TX',
  level: 'mid',
  employmentType: 'full-time',
  workplace: 'hybrid',
  salaryMin: 120000,
  salaryMax: 150000,
  currency: 'USD',
  technologies: ['react', 'typescript', 'node']
} as const

describe('page descriptions', () => {
  test('describe a job in one line', () => {
    expect(jobDescription({ ...JOB, technologies: [...JOB.technologies] }))
      .toBe('Mid-level full-time hybrid job at Acme in Austin, TX. $120K – $150K / year. React, TypeScript, Node.js.')
  })

  test('leave out what the job does not say', () => {
    expect(jobDescription({ ...JOB, location: '', salaryMin: null, salaryMax: null, technologies: [] }))
      .toBe('Mid-level full-time hybrid job at Acme.')
  })

  test('stay short enough for a search result, cut at a word', () => {
    const long = clip('word '.repeat(60))
    expect(long.length).toBeLessThanOrEqual(DESCRIPTION_MAX)
    expect(long).toMatch(/word…$/)
    expect(clip('  short\n text ')).toBe('short text')
  })
})
