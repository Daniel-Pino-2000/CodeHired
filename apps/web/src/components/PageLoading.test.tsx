import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { PAGE_LOADING_DELAY_MS, PageLoading } from './PageLoading.tsx'

describe('PageLoading', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('announces the load at once but shows no skeleton before the delay', () => {
    render(<PageLoading />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading page…')
    expect(screen.queryByTestId('page-skeleton')).not.toBeInTheDocument()
  })

  test('shows the skeleton once the delay has passed', () => {
    render(<PageLoading />)
    act(() => {
      vi.advanceTimersByTime(PAGE_LOADING_DELAY_MS)
    })
    expect(screen.getByTestId('page-skeleton')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Loading page…')
  })
})
