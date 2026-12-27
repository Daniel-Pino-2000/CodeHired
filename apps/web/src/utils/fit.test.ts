import assert from 'node:assert/strict'
import type { JobFit } from '@codehired/shared/api'
import { describe, test } from 'vitest'
import { fitBand, fitReasons, listOf } from './fit.ts'

const fit = (overrides: Partial<JobFit>): JobFit => ({
  score: 80,
  matchedSkills: ['react', 'typescript'],
  missingSkills: [],
  levelMatch: 'match',
  workplaceMatch: 'match',
  reason: '',
  ...overrides
})

const label = (slug: string) => ({ react: 'React', typescript: 'TypeScript', node: 'Node.js' })[slug] ?? slug

describe('the fit line', () => {
  test('names the matched skills, level and workplace', () => {
    assert.equal(fitReasons(fit({}), label), 'Uses React and TypeScript · your level · your workplace')
    assert.equal(
      fitReasons(fit({ matchedSkills: [], missingSkills: ['node'], levelMatch: 'mismatch', workplaceMatch: 'close' }), label),
      'No skills in common · not your level · a close workplace'
    )
  })

  test('leaves out what the profile has no wish for', () => {
    assert.equal(fitReasons(fit({ matchedSkills: ['node'], levelMatch: 'unknown', workplaceMatch: 'unknown' }), label), 'Uses Node.js')
  })

  test('a job that names no technologies says so, not that no skill is shared (#319)', () => {
    assert.equal(fitReasons(fit({ score: null, matchedSkills: [], workplaceMatch: 'unknown' }), label), 'Names no technologies to score · your level')
  })

  test('lists with commas and "and"', () => {
    assert.equal(listOf(['A', 'B', 'C']), 'A, B and C')
    assert.equal(listOf(['A']), 'A')
  })

  test('bands the score', () => {
    assert.deepEqual([fitBand(90), fitBand(75), fitBand(50), fitBand(49), fitBand(null)], ['strong', 'strong', 'fair', 'weak', 'none'])
  })
})
