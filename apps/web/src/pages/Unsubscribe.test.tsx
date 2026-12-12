import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import UnsubscribePage from './Unsubscribe.tsx'

const renderPage = (path: string) => render(<MemoryRouter initialEntries={[path]}><UnsubscribePage /></MemoryRouter>)

describe('UnsubscribePage', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  test('asks first, then removes the alert with the token from the link', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    renderPage('/unsubscribe?token=abc_123-XYZ')

    // Opening the link alone changes nothing
    expect(fetch).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))

    expect(await screen.findByRole('status')).toHaveTextContent("you won't get emails for this alert any more")
    expect(fetch).toHaveBeenCalledWith('/api/alerts/unsubscribe?token=abc_123-XYZ', expect.objectContaining({ method: 'POST' }))
  })

  test('says so when the alert is already gone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'This alert was already removed' }), { status: 404 })))
    renderPage('/unsubscribe?token=old')

    await userEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))

    expect(await screen.findByText(/already removed/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  test('turns the digest off with the token of a digest link', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    renderPage('/unsubscribe?digest=digest_token-1')

    expect(screen.getByRole('heading', { name: 'Job digest emails' })).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))

    expect(await screen.findByRole('status')).toHaveTextContent("you won't get the job digest any more")
    expect(fetch).toHaveBeenCalledWith('/api/digest/unsubscribe?token=digest_token-1', expect.objectContaining({ method: 'POST' }))
  })

  test('has nothing to do without a token', () => {
    renderPage('/unsubscribe')
    expect(screen.getByText(/already removed, or the link is incomplete/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
