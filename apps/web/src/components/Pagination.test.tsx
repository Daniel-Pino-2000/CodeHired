import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'
import { Pagination } from './Pagination.tsx'

describe('Pagination', () => {
  test('renders nothing for a single page', () => {
    const { container } = render(<Pagination currentPage={1} totalPages={1} onPageChange={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  test('marks the current page and disables Previous on the first one', () => {
    render(<Pagination currentPage={1} totalPages={3} onPageChange={() => {}} />)
    expect(screen.getByRole('button', { name: 'Page 1' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: /Previous/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Next/ })).toBeEnabled()
  })

  test('disables Next on the last page', () => {
    render(<Pagination currentPage={3} totalPages={3} onPageChange={() => {}} />)
    expect(screen.getByRole('button', { name: /Next/ })).toBeDisabled()
  })

  test('asks for the page that was clicked', async () => {
    const onPageChange = vi.fn()
    render(<Pagination currentPage={2} totalPages={3} onPageChange={onPageChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'Page 3' }))
    await userEvent.click(screen.getByRole('button', { name: /Previous/ }))
    await userEvent.click(screen.getByRole('button', { name: /Next/ }))

    expect(onPageChange.mock.calls).toEqual([[3], [1], [3]])
  })

  test('shows a window of pages, not every one', () => {
    const { container } = render(<Pagination currentPage={43} totalPages={412} onPageChange={() => {}} />)

    expect(screen.getAllByRole('button')).toHaveLength(7)
    expect(screen.getByRole('button', { name: 'Page 43' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: 'Page 412' })).toBeInTheDocument()
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2)
    expect(screen.getByText('Page 43 of 412')).toBeInTheDocument()
  })
})
