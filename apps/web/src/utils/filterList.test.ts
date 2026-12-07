import { describe, expect, test } from 'vitest'
import { joinList, splitList, withoutValue } from './filterList.ts'

describe('filter lists', () => {
  test('splits the URL form, dropping blanks and repeats', () => {
    expect(splitList('react, typescript,,react')).toEqual(['react', 'typescript'])
    expect(splitList('')).toEqual([])
  })

  test('joins back to the URL form', () => {
    expect(joinList(['react', 'node'])).toBe('react,node')
  })

  test('removes one value and keeps the others', () => {
    expect(withoutValue('react,typescript,node', 'typescript')).toBe('react,node')
    expect(withoutValue('react', 'react')).toBe('')
  })
})
