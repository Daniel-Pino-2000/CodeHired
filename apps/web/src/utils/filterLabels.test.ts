import { describe, expect, test } from 'vitest'
import type { SearchFilterValues } from '../config.ts'
import { describeFilters, filterChips, usedFilters } from './filterLabels.ts'

const EMPTY: SearchFilterValues = {
  text: '', technology: '', level: '', workplace: '', postedWithin: '', state: '', employmentType: '', minSalary: '', source: '', hasSalary: ''
}

describe('filter labels', () => {
  test('one chip per value of a list filter', () => {
    expect(filterChips({ technology: 'react,node', text: 'dev' }).map(({ key, value }) => [key, value]))
      .toEqual([['text', undefined], ['technology', 'react'], ['technology', 'node']])
  })

  test('describe a saved search in words, ignoring keys the page does not know', () => {
    expect(describeFilters({ text: 'react', workplace: 'remote', sort: 'salary' })).toBe('“react”, Remote')
    expect(describeFilters({})).toBe('All jobs')
  })

  test('an alert saves only the filters in use, trimmed', () => {
    expect(usedFilters({ ...EMPTY, text: ' react ', level: 'senior', state: ' ' })).toEqual({ text: 'react', level: 'senior' })
  })
})
