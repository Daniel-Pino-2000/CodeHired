import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { useAuthStore } from '../store/authStore.ts'
import { DeleteAccount } from './DeleteAccount.tsx'
import { ProtectedRoute } from './ProtectedRoute.tsx'

const USER = { id: 7, email: 'ana@example.com', name: 'Ana Smith', role: 'candidate' as const, createdAt: '2026-01-05T09:30:00Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const renderIt = () => render(
  <MemoryRouter initialEntries={['/account']}>
    <Routes>
      {/* As in App.tsx: signed out on the account page means the login page */}
      <Route element={<ProtectedRoute />}>
        <Route path='/account' element={<DeleteAccount />} />
      </Route>
      <Route path='/' element={<p>Home page</p>} />
      <Route path='/login' element={<p>Login page</p>} />
    </Routes>
  </MemoryRouter>
)

const answer = (status: number, body?: object) => vi.fn(async () => new Response(body ? JSON.stringify(body) : null, { status }))

describe('DeleteAccount', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => { vi.unstubAllGlobals() })

  test('names what goes, asks for the password, then deletes and signs out', async () => {
    const fetch = answer(204)
    vi.stubGlobal('fetch', fetch)
    renderIt()

    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }))
    expect(screen.getByText(/can't be undone/)).toBeInTheDocument()
    expect(screen.getByText(/resume file you uploaded/)).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()

    await userEvent.type(screen.getByLabelText('Your password'), 'correct horse battery')
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account for good' }))

    expect(await screen.findByText('Home page')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('/api/me', expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ password: 'correct horse battery' }) }))
    // The user is cleared when the page unmounts, which can land just after "Home page" shows
    await waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    expect(screen.queryByText('Login page')).not.toBeInTheDocument()
  })

  test('says so for a wrong password and keeps the user signed in', async () => {
    vi.stubGlobal('fetch', answer(403, { error: 'Wrong password' }))
    renderIt()

    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }))
    await userEvent.type(screen.getByLabelText('Your password'), 'nope')
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account for good' }))

    expect(await screen.findByText('Wrong password')).toBeInTheDocument()
    expect(useAuthStore.getState().user).toEqual(USER)
  })

  test('shows the API\'s reason when the resume file could not be deleted', async () => {
    const reason = "Couldn't delete your resume file, so nothing was deleted. Try again in a few minutes."
    vi.stubGlobal('fetch', answer(502, { error: reason }))
    renderIt()

    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }))
    await userEvent.type(screen.getByLabelText('Your password'), 'correct horse battery')
    await userEvent.click(screen.getByRole('button', { name: 'Delete my account for good' }))

    expect(await screen.findByText(reason)).toBeInTheDocument()
    expect(useAuthStore.getState().user).toEqual(USER)
  })

  test('cancel closes the confirmation without a request', async () => {
    const fetch = answer(204)
    vi.stubGlobal('fetch', fetch)
    renderIt()

    await userEvent.click(screen.getByRole('button', { name: 'Delete my account' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.getByRole('button', { name: 'Delete my account' })).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })
})
