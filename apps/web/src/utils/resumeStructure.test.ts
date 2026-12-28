import { describe, expect, test } from 'vitest'
import type { StructuredResume } from '@codehired/shared/api'
import { cleanResume, moveSectionUp, resumeOrder } from './resumeStructure.ts'

const section = (id: string, text = 'A line') => ({ id, heading: id.toUpperCase(), items: [{ id: `b${id.slice(1)}`, text }] })

const RESUME: StructuredResume = {
  name: 'Ana Smith',
  headline: '',
  summary: [],
  experience: [],
  education: [],
  skills: [],
  sections: [section('s1'), section('s2')]
}
const ORDER = ['s1', 'experience', 'summary', 's2', 'education', 'skills']

describe('the order of the parts (#331)', () => {
  test('is the usual one in a resume saved without it', () => {
    expect(resumeOrder(RESUME)).toEqual(['summary', 'experience', 'education', 'skills', 's1', 's2'])
  })

  test('has every part once: a new section goes last, one that is gone or repeated is left out', () => {
    const sections = [section('s2'), section('s7')]
    expect(resumeOrder({ order: ['s2', ...ORDER], sections }))
      .toEqual(['s2', 'experience', 'summary', 'education', 'skills', 's7'])
    expect(resumeOrder({ order: ['skills'], sections: [] })).toEqual(['skills', 'summary', 'experience', 'education'])
  })

  test('is saved without a section left empty, and never added to a resume without one', () => {
    const emptied = { ...RESUME, sections: [section('s1', ' '), section('s2')], order: ORDER }
    expect(cleanResume(emptied).order).toEqual(['experience', 'summary', 's2', 'education', 'skills'])
    expect(cleanResume(RESUME)).not.toHaveProperty('order')
  })

  test('moving a section up puts it right above the one before it', () => {
    const moved = moveSectionUp({ ...RESUME, order: ORDER }, 1)
    expect(moved.sections.map((s) => s.id)).toEqual(['s2', 's1'])
    expect(moved.order).toEqual(['s2', 's1', 'experience', 'summary', 'education', 'skills'])
    expect(moveSectionUp(RESUME, 1)).toEqual({ sections: [RESUME.sections[1], RESUME.sections[0]] })
  })
})
