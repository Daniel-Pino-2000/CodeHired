import { describe, expect, test } from 'vitest'
import { GAP, pageItems } from './pagination.ts'

describe('pageItems', () => {
  test('lists every page when there are few', () => {
    expect(pageItems(1, 1)).toEqual([1])
    expect(pageItems(3, 7)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  test('first page of many', () => {
    expect(pageItems(1, 412)).toEqual([1, 2, 3, 4, 5, GAP, 412])
  })

  test('a middle page of many', () => {
    expect(pageItems(43, 412)).toEqual([1, GAP, 42, 43, 44, GAP, 412])
  })

  test('last page of many', () => {
    expect(pageItems(412, 412)).toEqual([1, GAP, 408, 409, 410, 411, 412])
  })

  test('a gap always hides at least two pages', () => {
    expect(pageItems(4, 412)).toEqual([1, 2, 3, 4, 5, GAP, 412])
    expect(pageItems(5, 412)).toEqual([1, GAP, 4, 5, 6, GAP, 412])
    expect(pageItems(408, 412)).toEqual([1, GAP, 407, 408, 409, GAP, 412])
    expect(pageItems(409, 412)).toEqual([1, GAP, 408, 409, 410, 411, 412])
  })

  test('never shows more than seven items', () => {
    for (let total = 1; total <= 30; total++) {
      for (let current = 1; current <= total; current++) {
        const items = pageItems(current, total)
        expect(items.length).toBeLessThanOrEqual(7)
        expect(items).toContain(current)
      }
    }
  })
})
