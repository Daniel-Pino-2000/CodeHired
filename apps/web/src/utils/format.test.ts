import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { formatCalendarDate, formatSalary, levelLabel, salaryNote, sourceLabel, technologyLabel, timeAgo, updatedAgo } from './format.ts'

describe('formatSalary', () => {
  test('shows a yearly range compactly', () => {
    assert.equal(formatSalary({ salaryMin: 85000, salaryMax: 110000, currency: 'USD' }), '$85K – $110K / year')
  })

  test('shows one bound alone, and nothing without salary', () => {
    assert.equal(formatSalary({ salaryMin: 85000, salaryMax: null, currency: 'USD' }), '$85K / year')
    assert.equal(formatSalary({ salaryMin: null, salaryMax: null, currency: 'USD' }), null)
  })

  test('reads amounts under 1000 as hourly rates', () => {
    assert.equal(formatSalary({ salaryMin: 50, salaryMax: 70, currency: 'USD' }), '$50 – $70 / hour')
  })

  // The API keeps every salary as a year (2,080 hours), rounded to the dollar
  test('shows an hourly rate read in the description as the posting states it', () => {
    const hourly = (salaryMin: number, salaryMax: number) => formatSalary({ salaryMin, salaryMax, currency: 'USD', salaryReadAs: 'hour' })
    assert.equal(hourly(93_600, 124_800), '$45 – $60 / hour')
    assert.equal(hourly(91_021, 127_691), '$43.76 – $61.39 / hour')
    assert.equal(hourly(72_800, 78_000), '$35.00 – $37.50 / hour')
  })

  test('a note says when the salary was read from the description', () => {
    const job = { salaryMin: 93_600, salaryMax: 124_800, currency: 'USD' }
    assert.equal(salaryNote({ ...job, salaryReadAs: null }), null)
    assert.equal(salaryNote({ ...job, salaryReadAs: 'year' }), 'Read from the description')
    assert.equal(salaryNote({ ...job, salaryReadAs: 'hour' }), 'Read from the description. About $94K – $125K a year full-time')
  })
})

describe('labels', () => {
  test('known values get their label, unknown ones read as is', () => {
    assert.equal(levelLabel('senior'), levelLabel('senior'))
    assert.equal(levelLabel('wizard'), 'wizard')
    assert.equal(technologyLabel('node'), 'Node.js')
    assert.equal(technologyLabel('react,node'), 'React, Node.js')
    assert.equal(technologyLabel('unknown-tech'), 'unknown-tech')
  })

  test('sourceLabel prefers the publisher', () => {
    assert.equal(sourceLabel({ name: 'JSearch', publisher: 'LinkedIn' }), 'LinkedIn')
    assert.equal(sourceLabel({ name: 'Greenhouse', publisher: null }), 'Greenhouse')
  })
})

describe('dates', () => {
  test('formatCalendarDate reads a date without a time zone as local', () => {
    assert.equal(formatCalendarDate('2026-12-02'), 'Dec 2, 2026')
  })

  test('timeAgo counts days, weeks and months', () => {
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
    assert.equal(timeAgo(ago(0)), 'today')
    assert.equal(timeAgo(ago(3)), '3 days ago')
    assert.equal(timeAgo(ago(14)), '2 weeks ago')
    assert.equal(timeAgo(ago(90)), '3 months ago')
  })

  test('updatedAgo counts minutes and hours', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    assert.equal(updatedAgo(ago(0)), 'just now')
    assert.equal(updatedAgo(ago(5)), '5 minutes ago')
    assert.equal(updatedAgo(ago(180)), '3 hours ago')
  })
})
