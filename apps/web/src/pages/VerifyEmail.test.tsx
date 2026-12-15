import type { User } from '@codehired/shared/api'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { VerifyEmailBanner } from '../components/VerifyEmailBanner.tsx'
import { useAuthStore } from '../store/authStore.ts'
import VerifyEmailPage from './VerifyEmail.tsx'

const USER: User = {
  id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z',
  emailVerified: false, verifyBy: null, verificationRequired: true
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const renderPage = (path = '/verify-email?token=tok_123') => render(
  <StrictMode><MemoryRouter initialEntries={[path]}><VerifyEmailPage /></MemoryRouter></StrictMode>
)

describe('VerifyEmailPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    useAuthStore.setState({ user: null, status: 'loading' })
  })

  test('POSTs the token once, even in StrictMode, and then the user reads as verified', async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => url.endsWith('/auth/me')
      ? json({ user: { ...USER, emailVerified: true, verificationRequired: false } })
      : new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    renderPage()

    expect(await screen.findByText(/Your email is verified/)).toBeInTheDocument()
    const posts = fetch.mock.calls.filter(([url]) => url === '/api/auth/verify-email')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.[1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: 'tok_123' }) }))
    expect(useAuthStore.getState().user?.emailVerified).toBe(true)
  })

  test('an expired link says so and sends a new one for a signed-in user', async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    const fetch = vi.fn(async (url: string) => url === '/api/auth/verify-email'
      ? json({ error: 'This link has expired.', code: 'token_expired' }, 400)
      : new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    renderPage()

    expect(await screen.findByText(/This link has expired/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Send a new link' }))
    expect(await screen.findByText(/Check your inbox, and your spam folder, for the new link/)).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('/api/auth/resend-verification', expect.objectContaining({ method: 'POST' }))
  })

  test('a used link asks a signed-out visitor to sign in to get a new one', async () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Used', code: 'token_invalid' }, 400)))
    renderPage()

    expect(await screen.findByText(/isn't valid or was already used/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in to send a new link' })).toBeInTheDocument()
  })

  test('without a token there is nothing to send', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    renderPage('/verify-email')
    expect(screen.getByText(/isn't valid or was already used/)).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('VerifyEmailBanner', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    useAuthStore.setState({ user: null, status: 'loading' })
  })

  const renderBanner = () => render(<MemoryRouter><VerifyEmailBanner /></MemoryRouter>)

  test('shows nothing signed out or verified', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    const { container, rerender } = renderBanner()
    expect(container).toBeEmptyDOMElement()
    useAuthStore.setState({ user: { ...USER, emailVerified: true, verificationRequired: false } })
    rerender(<MemoryRouter><VerifyEmailBanner /></MemoryRouter>)
    expect(container).toBeEmptyDOMElement()
  })

  test('asks a new account to verify, and resends the link', async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    renderBanner()

    const banner = screen.getByRole('region', { name: 'Email verification' })
    expect(banner).toHaveTextContent('Verify your email to get job alerts')
    expect(banner).toHaveTextContent('ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send a new link' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Sent')
  })

  test('gives an existing account its deadline, and shows a failed resend', async () => {
    useAuthStore.setState({ user: { ...USER, verifyBy: '2026-12-28T10:00:00Z', verificationRequired: false }, status: 'ready' })
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'You asked for a new link a moment ago.' }, 429)))
    renderBanner()

    expect(screen.getByRole('region', { name: 'Email verification' })).toHaveTextContent('Verify your email by December 28 to keep job alerts')
    await userEvent.click(screen.getByRole('button', { name: 'Send a new link' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('a moment ago')
  })
})
