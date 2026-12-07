import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { SearchFilterValues } from '../config.ts'
import { SearchFilters } from './SearchFilters.tsx'

const filters = (changes: Partial<SearchFilterValues> = {}) =>
  ({ text: '', technology: '', level: '', workplace: '', postedWithin: '', state: '', employmentType: '', minSalary: '', source: '', hasSalary: '', ...changes }) as SearchFilterValues

describe('SearchFilters', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  test('tells the parent about the text only after the user stops typing', () => {
    const onChange = vi.fn()
    render(<SearchFilters filters={filters()} sources={[]} onChange={onChange} />)
    const box = screen.getByRole('searchbox', { name: 'Search jobs' })

    fireEvent.change(box, { target: { value: 're' } })
    act(() => { vi.advanceTimersByTime(200) })
    fireEvent.change(box, { target: { value: 'react' } })
    act(() => { vi.advanceTimersByTime(299) })
    expect(onChange).not.toHaveBeenCalled()
    expect(box).toHaveValue('react')

    act(() => { vi.advanceTimersByTime(1) })
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ text: 'react' })
  })

  test('sends pending text at once when the box loses focus, and only once', () => {
    const onChange = vi.fn()
    render(<SearchFilters filters={filters()} sources={[]} onChange={onChange} />)
    const box = screen.getByRole('searchbox', { name: 'Search jobs' })

    fireEvent.change(box, { target: { value: 'react' } })
    fireEvent.blur(box)
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ text: 'react' })

    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.blur(box)
    expect(onChange).toHaveBeenCalledOnce()
  })

  test('reports a select change at once', () => {
    const onChange = vi.fn()
    render(<SearchFilters filters={filters()} sources={[]} onChange={onChange} />)

    fireEvent.change(screen.getByLabelText('Experience level'), { target: { value: 'senior' } })
    expect(onChange).toHaveBeenCalledWith({ level: 'senior' })
  })

  test('follows the text filter when it changes from outside', () => {
    const { rerender } = render(<SearchFilters filters={filters({ text: 'react' })} sources={[]} onChange={() => {}} />)
    expect(screen.getByRole('searchbox')).toHaveValue('react')

    rerender(<SearchFilters filters={filters()} sources={[]} onChange={() => {}} />)
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })
})
