import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { PastedPosting, User } from '@codehired/shared/api'
import { useAuthStore } from '../store/authStore.ts'
import { PastePosting } from './PastePosting.tsx'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }
const POSTING = `Run our platform. ${'Three years of Kotlin. '.repeat(10)}<img src=x onerror=alert(1)>`

// The API with one user's text
function stubApi (stored: PastedPosting | null = null) {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    calls.push(method)
    if (method === 'DELETE') {
      stored = null
      return new Response(null, { status: 204 })
    }
    if (method === 'PUT') stored = { text: (JSON.parse(String(init.body)) as PastedPosting).text, updatedAt: '2026-12-29T10:00:00Z' }
    return Response.json({ posting: stored })
  }))
  return calls
}

function renderPanel () {
  const onChange = vi.fn()
  render(
    <MemoryRouter initialEntries={['/jobs/job-1']}>
      <PastePosting jobId='job-1' publisher='Adzuna' url='https://jobs.example.com/a' onChange={onChange} />
    </MemoryRouter>
  )
  return onChange
}

describe('PastePosting (#359)', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => { vi.unstubAllGlobals() })

  test('says that a check is limited, with the original posting next to the box', async () => {
    stubApi()
    renderPanel()

    expect(await screen.findByRole('textbox', { name: "Paste the description from the employer's own posting" })).toHaveValue('')
    expect(screen.getByRole('heading', { name: 'Only a short preview here' })).toBeInTheDocument()
    expect(screen.getByText(/Adzuna shares only the first lines/)).toHaveTextContent('a fit check on it is limited')
    expect(screen.getByRole('link', { name: /Open the original posting/ })).toHaveAttribute('href', 'https://jobs.example.com/a')
  })

  test('a visitor is told too, and offered to sign in', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    const calls = stubApi()
    renderPanel()

    expect(screen.getByText(/a fit check on it is limited/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(calls).toEqual([])
  })

  test('saves, edits and removes the text, and never shows it as HTML', async () => {
    const calls = stubApi()
    const onChange = renderPanel()

    await userEvent.click(await screen.findByRole('textbox'))
    await userEvent.paste(POSTING)
    await userEvent.click(screen.getByRole('button', { name: 'Use this text' }))

    const title = await screen.findByRole('heading', { name: 'Using the posting you pasted' })
    expect(title).toHaveFocus()
    expect(screen.getByText(/Only you can see it/)).toHaveTextContent('Dec 29, 2026')
    expect(onChange).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Edit the text' }))
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(screen.getByRole('textbox')).toHaveValue(POSTING)
    expect(document.querySelector('img')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await userEvent.click(screen.getByRole('button', { name: 'Remove it' }))
    expect(await screen.findByRole('textbox')).toHaveValue('')
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(calls).toEqual(['GET', 'PUT', 'DELETE'])
  })

  test('shows the text pasted on an earlier visit as in use', async () => {
    stubApi({ text: POSTING, updatedAt: '2026-12-28T10:00:00Z' })
    renderPanel()
    expect(await screen.findByRole('heading', { name: 'Using the posting you pasted' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  test('a text too short to be a posting is not sent', async () => {
    const calls = stubApi()
    renderPanel()
    await userEvent.type(await screen.findByRole('textbox'), 'Engineer')
    await userEvent.click(screen.getByRole('button', { name: 'Use this text' }))
    expect(screen.getByRole('alert')).toHaveTextContent('at least 100 characters')
    expect(calls).toEqual(['GET'])
  })

  test('an error from the API keeps the text in the box', async () => {
    stubApi()
    renderPanel()
    await userEvent.click(await screen.findByRole('textbox'))
    await userEvent.paste(POSTING)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'You have 200 pasted postings. Remove some first.' }, { status: 409 })))
    await userEvent.click(screen.getByRole('button', { name: 'Use this text' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Remove some first')
    expect(screen.getByRole('textbox')).toHaveValue(POSTING)
  })
})
