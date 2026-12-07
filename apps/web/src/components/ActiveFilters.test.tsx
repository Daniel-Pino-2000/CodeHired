import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import type { SearchFilterValues } from '../config.ts'
import { ActiveFilters } from './ActiveFilters.tsx'

const filters = (changes: Partial<SearchFilterValues> = {}) =>
  ({ text: '', technology: '', level: '', workplace: '', postedWithin: '', state: '', employmentType: '', minSalary: '', source: '', hasSalary: '', ...changes }) as SearchFilterValues

describe('ActiveFilters', () => {
  test('renders nothing without filters', () => {
    const { container } = render(<ActiveFilters filters={filters()} sources={[]} onRemove={() => {}} onClear={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  test('gives each technology its own chip, which removes only that one', () => {
    const onRemove = vi.fn()
    render(<ActiveFilters filters={filters({ technology: 'react,typescript,node', level: 'senior' })} sources={[]} onRemove={onRemove} onClear={() => {}} />)

    const chips = within(screen.getByRole('list', { name: 'Active filters' })).getAllByRole('button')
    expect(chips.map((chip) => chip.textContent)).toEqual(['React×', 'TypeScript×', 'Node.js×', 'Senior×'])

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: TypeScript' }))
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('technology', 'typescript')

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Senior' }))
    expect(onRemove).toHaveBeenLastCalledWith('level', undefined)
  })
})
