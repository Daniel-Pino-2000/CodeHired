import { describe, expect, test } from 'vitest'
import { editDistance } from './editDistance.ts'

describe('editDistance', () => {
  test('counts the characters inserted, deleted or changed', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3)
    expect(editDistance('Built APIs', 'Built APIs')).toBe(0)
    expect(editDistance('', 'abc')).toBe(3)
    expect(editDistance('abc', '')).toBe(3)
    expect(editDistance('Built Python APIs', 'Built Python REST APIs')).toBe(5)
  })

  test('stops at the cap', () => {
    expect(editDistance('a'.repeat(50), 'b'.repeat(50), 10)).toBe(10)
    expect(editDistance('a', 'b'.repeat(30), 10)).toBe(10)
  })
})
