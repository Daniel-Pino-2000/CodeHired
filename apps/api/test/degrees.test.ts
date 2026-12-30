// Degrees against the education of the reviewed resume (#362), with the cases the agent's Python
// rules are tested with too (apps/agent/tests/test_degrees.py). Every resume here is fictional.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { joinText, type CandidateFit, type Degree, type Education } from '../src/utils/degrees.js'
import { findingsFor, type Requirement } from '../src/utils/requirements.js'

interface DegreeVectors {
  today: string
  afterHire: Array<{ text: string, quote: string, later: boolean }>
  cases: Array<{ name: string, degrees: Degree[], asks: Array<{ text: string, quote?: string, fit: CandidateFit, compared: string | null }> }>
}

const { today, cases, afterHire } = JSON.parse(
  readFileSync(new URL('../../../packages/shared/degree-vectors.json', import.meta.url), 'utf8')
) as DegreeVectors
const TODAY = new Date(`${today}T12:00:00Z`)
const CS: Education = { status: 'reviewed', degrees: [{ degree: 'BS in Computer Science', start: '', end: '2019' }] }

const ask = (requirement: string, quote = requirement, more: Partial<Requirement> = {}): Requirement =>
  ({ category: 'experience', requirement, quote, required: true, years: null, ...more })
const check = (requirements: Requirement[], education = CS, yearsOfExperience: number | null = null) =>
  findingsFor(requirements, { skills: [], levels: [], workplaces: [], yearsOfExperience }, education, TODAY)

describe('degrees', () => {
  for (const { name, degrees, asks } of cases) {
    for (const { text, quote, fit, compared } of asks) {
      test(`${name}: ${text}`, () => {
        const [found] = check([ask(text, quote)], { status: 'reviewed', degrees })
        assert.deepEqual([found.candidate, found.compared?.text ?? null], [fit, compared])
      })
    }
  }

  test('years beside a degree: both, or a choice', () => {
    const cases: Array<[string, number, CandidateFit, string | null]> = [
      ["Bachelor's degree and 5+ years of experience", 6, 'meets', 'resume'],
      ["Bachelor's degree and 5+ years of experience", 2, 'gap', 'profile'],
      ["Master's degree and 5+ years of experience", 6, 'gap', 'resume'],
      ["Master's degree or 5+ years of experience", 6, 'meets', 'profile'],
      ["5+ years of experience or a Master's degree", 6, 'meets', 'profile'],
      ["Bachelor's degree or 5+ years of experience", 2, 'meets', 'resume'],
      ["Bachelor's in CS or a related field, 5+ years of experience", 2, 'gap', 'profile']
    ]
    for (const [text, years, fit, source] of cases) {
      const [found] = check([ask(text, text, { years: 5 })], CS, years)
      assert.deepEqual([found.candidate, found.compared?.source ?? null], [fit, source], `${text}, with ${years} years`)
    }
  })

  test('a certification to earn once hired', () => {
    const epic = 'Certification in at least one Epic module within the first year of employment'
    const both = 'Security+ required and CISSP certification within 6 months of hire'
    const cases: Array<[string, string, boolean]> = [
      [epic, epic, true],
      ['Epic certification', epic, true],
      ['Security+', 'Ability to obtain a Security+ certification within 90 days', true],
      ['CISSP', both, true],
      ['Security+', both, false],
      ['CISSP', 'CISSP certification earned within the last 3 years', false],
      ['Relocation', 'Relocate to Tampa within 6 months of hire', false]
    ]
    for (const [text, quote, later] of cases) {
      const [found] = check([ask(text, quote)])
      assert.deepEqual([found.afterHire, found.dealBreaker], [later, !later], `${text}: ${quote}`)
    }
  })

  for (const { text, quote, later } of afterHire) {
    test(`a named course or training to earn once hired: ${text}: ${quote}`, () => {
      const [found] = check([ask(text, quote)])
      assert.deepEqual([found.afterHire, found.dealBreaker], [later, !later])
    })
  }

  test('the joined words', () => {
    assert.equal(joinText(["Bachelor's degree", "bachelor's degree"]), "Bachelor's degree")
    assert.equal(joinText(["Bachelor's degree", "Bachelor's degree in CS"]), "Bachelor's degree in CS")
    assert.equal(joinText(['BS in CS', 'MS in Math']), 'BS in CS or MS in Math')
  })
})
