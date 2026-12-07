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

  describe('technology', () => {
    const technologyBox = () => screen.getByRole('combobox', { name: 'Technology' })

    test('sums up the technologies picked by the URL', () => {
      render(<SearchFilters filters={filters({ technology: 'react,typescript,node' })} sources={[]} onChange={() => {}} />)
      expect(technologyBox()).toHaveAttribute('placeholder', 'React, TypeScript +1')
      expect(technologyBox()).toHaveAccessibleDescription('Picked: React, TypeScript, Node.js')
    })

    test('adds a typed technology to the ones already picked', () => {
      const onChange = vi.fn()
      render(<SearchFilters filters={filters({ technology: 'react,typescript,node' })} sources={[]} onChange={onChange} />)

      fireEvent.change(technologyBox(), { target: { value: 'Rust' } })
      fireEvent.keyDown(technologyBox(), { key: 'Enter' })
      expect(onChange).toHaveBeenCalledExactlyOnceWith({ technology: 'react,typescript,node,rust' })
      expect(technologyBox()).toHaveValue('')
    })

    test('offers the whole dictionary, without the ones picked', () => {
      const { container } = render(<SearchFilters filters={filters({ technology: 'react' })} sources={[]} onChange={() => {}} />)
      const suggestions = [...container.querySelectorAll('datalist option')].map((option) => option.getAttribute('value'))
      expect(suggestions).toContain('Rust')
      expect(suggestions).toContain('TypeScript')
      expect(suggestions).not.toContain('React')
    })

    test('says so when the name is not in the dictionary', () => {
      const onChange = vi.fn()
      render(<SearchFilters filters={filters()} sources={[]} onChange={onChange} />)

      fireEvent.change(technologyBox(), { target: { value: 'Cobolt' } })
      fireEvent.keyDown(technologyBox(), { key: 'Enter' })
      expect(onChange).not.toHaveBeenCalled()
      expect(technologyBox()).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByText(/"Cobolt" isn't in the list/)).toBeInTheDocument()
    })

    test('Backspace in the empty box removes the last technology and keeps the others', () => {
      const onChange = vi.fn()
      render(<SearchFilters filters={filters({ technology: 'react,typescript' })} sources={[]} onChange={onChange} />)

      fireEvent.keyDown(technologyBox(), { key: 'Backspace' })
      expect(onChange).toHaveBeenCalledExactlyOnceWith({ technology: 'react' })
    })

    test('stops at the most the API takes', () => {
      const twenty = Array.from({ length: 20 }, (_, index) => `tech-${index}`).join(',')
      render(<SearchFilters filters={filters({ technology: twenty })} sources={[]} onChange={() => {}} />)
      expect(technologyBox()).toBeDisabled()
    })
  })

  test('follows the text filter when it changes from outside', () => {
    const { rerender } = render(<SearchFilters filters={filters({ text: 'react' })} sources={[]} onChange={() => {}} />)
    expect(screen.getByRole('searchbox')).toHaveValue('react')

    rerender(<SearchFilters filters={filters()} sources={[]} onChange={() => {}} />)
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })
})
