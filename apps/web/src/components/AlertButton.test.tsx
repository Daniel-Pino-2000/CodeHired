import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { SavedSearch, User } from '@codehired/shared/api'
import { useAuthStore } from '../store/authStore.ts'
import { AlertButton } from './AlertButton.tsx'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const SEARCH: SavedSearch = {
  id: 7,
  filters: { text: 'react', workplace: 'remote' },
  frequency: 'daily',
  createdAt: '2026-12-08T10:00:00Z',
  lastCheckedAt: '2026-12-08T10:00:00Z'
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const renderButton = (filters: Record<string, string>) =>
  render(<MemoryRouter initialEntries={['/search?text=react&workplace=remote']}><AlertButton filters={filters} /></MemoryRouter>)

describe('AlertButton', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  test('signed out, links to the login page and back to the search', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    renderButton({ text: 'react' })

    expect(screen.getByRole('link', { name: 'Sign in to get alerts' }))
      .toHaveAttribute('href', `/login?${new URLSearchParams({ next: '/search?text=react&workplace=remote' })}`)
  })

  test('saves the filters as an alert and says how often it emails', async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    const fetch = vi.fn(async () => json(SEARCH, 201))
    vi.stubGlobal('fetch', fetch)
    renderButton(SEARCH.filters)

    await userEvent.click(screen.getByRole('button', { name: 'Notify me' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Alert on: a daily email when new jobs match.')
    expect(screen.getByRole('link', { name: 'Manage alerts' })).toHaveAttribute('href', '/account#alerts')
    expect(fetch).toHaveBeenCalledWith('/api/me/saved-searches', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ filters: SEARCH.filters })
    }))
  })

  test('needs a filter to search for', () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    renderButton({})
    expect(screen.getByRole('button', { name: 'Notify me' })).toBeDisabled()
  })

  test("shows the API's message past the limit", async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'You can have at most 10 alerts: delete one first' }, 409)))
    renderButton({ text: 'react' })

    await userEvent.click(screen.getByRole('button', { name: 'Notify me' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('You can have at most 10 alerts: delete one first')
    expect(screen.getByRole('button', { name: 'Notify me' })).toBeEnabled()
  })
})
