import { act, fireEvent, render, screen, within } from '@testing-library/react'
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

    fireEvent.change(screen.getByLabelText('Date posted'), { target: { value: '7d' } })
    expect(onChange).toHaveBeenCalledWith({ postedWithin: '7d' })
  })

  describe('several levels, workplaces or contract types', () => {
    const levelButton = () => screen.getByRole('button', { name: /^Experience level:/ })

    test('the button sums up what the URL picked', () => {
      const { rerender } = render(<SearchFilters filters={filters()} sources={[]} onChange={() => {}} />)
      expect(levelButton()).toHaveAccessibleName('Experience level: Any level')

      rerender(<SearchFilters filters={filters({ level: 'junior' })} sources={[]} onChange={() => {}} />)
      expect(levelButton()).toHaveAccessibleName('Experience level: Junior')

      rerender(<SearchFilters filters={filters({ level: 'junior,mid' })} sources={[]} onChange={() => {}} />)
      expect(levelButton()).toHaveTextContent('Junior +1')
      expect(levelButton()).toHaveAccessibleName('Experience level: Junior +1, 2 picked')

      rerender(<SearchFilters filters={filters({ level: 'junior,intern' })} sources={[]} onChange={() => {}} />)
      expect(levelButton()).toHaveAccessibleName('Experience level: Entry level, 2 picked')
    })

    test('"Entry level" picks Intern and Junior together, and unpicks both (#108)', () => {
      const onChange = vi.fn()
      const { rerender } = render(<SearchFilters filters={filters({ level: 'senior' })} sources={[]} onChange={onChange} />)
      fireEvent.click(levelButton())
      const entryLevel = () => screen.getByRole('checkbox', { name: /^Entry level/ })
      expect(entryLevel()).toHaveAccessibleName('Entry level Intern + Junior')
      expect(entryLevel()).not.toBeChecked()

      fireEvent.click(entryLevel())
      expect(onChange).toHaveBeenLastCalledWith({ level: 'intern,junior,senior' })

      rerender(<SearchFilters filters={filters({ level: 'intern,junior,senior' })} sources={[]} onChange={onChange} />)
      expect(entryLevel()).toBeChecked()
      fireEvent.click(entryLevel())
      expect(onChange).toHaveBeenLastCalledWith({ level: 'senior' })
    })

    test('opens a list of checkboxes with the picked ones checked', () => {
      render(<SearchFilters filters={filters({ workplace: 'remote,hybrid' })} sources={[]} onChange={() => {}} />)
      const button = screen.getByRole('button', { name: /^Workplace:/ })
      expect(button).toHaveAttribute('aria-expanded', 'false')

      fireEvent.click(button)
      expect(button).toHaveAttribute('aria-expanded', 'true')
      const group = screen.getByRole('group', { name: 'Workplace' })
      expect(within(group).getByRole('checkbox', { name: 'Remote' })).toBeChecked()
      expect(within(group).getByRole('checkbox', { name: 'Hybrid' })).toBeChecked()
      expect(within(group).getByRole('checkbox', { name: 'On-site' })).not.toBeChecked()

      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('group', { name: 'Workplace' })).not.toBeInTheDocument()
      expect(button).toHaveFocus()
    })

    test('checking adds a value in the list order, unchecking removes only that one', () => {
      const onChange = vi.fn()
      render(<SearchFilters filters={filters({ level: 'junior' })} sources={[]} onChange={onChange} />)
      fireEvent.click(levelButton())

      fireEvent.click(screen.getByRole('checkbox', { name: 'Intern' }))
      expect(onChange).toHaveBeenLastCalledWith({ level: 'intern,junior' })

      fireEvent.click(screen.getByRole('checkbox', { name: 'Junior' }))
      expect(onChange).toHaveBeenLastCalledWith({ level: '' })
    })

    test('contract types live under "More filters" and work the same way', () => {
      const onChange = vi.fn()
      render(<SearchFilters filters={filters({ employmentType: 'contract' })} sources={[]} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: /^Contract:/ }))

      fireEvent.click(screen.getByRole('checkbox', { name: 'Part-time' }))
      expect(onChange).toHaveBeenLastCalledWith({ employmentType: 'part-time,contract' })
    })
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
