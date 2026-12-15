import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import type { ChatReply } from '../services/agent.ts'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import { useAuthStore } from '../store/authStore.ts'
import AssistantPage from './Assistant.tsx'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const REPLY: ChatReply = {
  answer: 'One remote Python job: Backend Engineer at Acme.',
  stop_reason: 'answer',
  pending_actions: [],
  tool_calls: [{ name: 'search_jobs', arguments: { technology: 'python', workplace: 'remote' }, ok: true }],
  trajectory_id: 't1',
  steps: 2,
  chats_left_today: 4
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const renderPage = (path = '/assistant') => render(<MemoryRouter initialEntries={[path]}><AssistantPage /></MemoryRouter>)

async function ask (text: string) {
  await userEvent.type(screen.getByLabelText('Message to the assistant'), text)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
}

describe('AssistantPage', () => {
  beforeEach(() => {
    sessionStorage.clear()
    useAuthStore.setState({ user: USER, status: 'ready' })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  test('signed out, shows a preview with "Sign in to try it" and never calls the agent', () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    useAuthStore.setState({ user: null, status: 'ready' })
    renderPage('/assistant?job=42')

    expect(screen.getByText('Find remote TypeScript jobs for a mid-level developer')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in to try it' })).toHaveAttribute('href', `/login?next=${encodeURIComponent('/assistant?job=42')}`)
    expect(screen.getByRole('link', { name: /recorded conversation/ })).toBeInTheDocument()
    expect(screen.getByText(/5 messages a day/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Message to the assistant')).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('"Ask the assistant about this job" fills in a draft the user can edit, and sends nothing', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    renderPage('/assistant?job=42')

    const box = screen.getByLabelText('Message to the assistant')
    expect(box).toHaveValue('Is this job a good fit for me, and what should I highlight? (job 42)')
    await userEvent.type(box, ' Thanks')
    expect(box).toHaveValue('Is this job a good fit for me, and what should I highlight? (job 42) Thanks')
    expect(fetch).not.toHaveBeenCalled()
  })

  test('an empty search hands its terms over as a draft', () => {
    renderPage('/assistant?q=rust%20embedded')
    expect(screen.getByLabelText('Message to the assistant')).toHaveValue('Find jobs for "rust embedded", or similar ones if there are none')
  })

  test('the conversation survives leaving the page, until "New conversation"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(REPLY)))
    const first = renderPage()
    await ask('remote python jobs?')
    expect(await screen.findByText(REPLY.answer)).toBeInTheDocument()
    first.unmount()

    renderPage()
    expect(screen.getByText('remote python jobs?')).toBeInTheDocument()
    expect(screen.getByText(REPLY.answer)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(screen.queryByText(REPLY.answer)).not.toBeInTheDocument()
    expect(sessionStorage.length).toBe(0)
  })

  test("another account in the same tab doesn't see the conversation", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(REPLY)))
    const first = renderPage()
    await ask('remote python jobs?')
    expect(await screen.findByText(REPLY.answer)).toBeInTheDocument()
    first.unmount()

    useAuthStore.setState({ user: { ...USER, id: 2 }, status: 'ready' })
    renderPage()
    expect(screen.queryByText(REPLY.answer)).not.toBeInTheDocument()
  })

  test('a question left before its answer came back returns as the draft', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    const first = renderPage()
    await ask('still waiting?')
    expect(await screen.findByText(/Working on it/)).toBeInTheDocument()
    first.unmount()

    renderPage()
    expect(screen.queryByText('still waiting?', { selector: 'p' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Message to the assistant')).toHaveValue('still waiting?')
  })

  test('shows the answer, the tools it used and the messages left, and sends the history back', async () => {
    const fetch = vi.fn(async () => json(REPLY))
    vi.stubGlobal('fetch', fetch)
    renderPage()

    await ask('remote python jobs?')

    expect(await screen.findByText(REPLY.answer)).toBeInTheDocument()
    expect(screen.getByText('Searched jobs')).toBeInTheDocument()
    expect(screen.getByText('(technology: python, workplace: remote)')).toBeInTheDocument()
    expect(screen.getByText('4 messages left today.')).toBeInTheDocument()
    expect(fetch).toHaveBeenLastCalledWith('/agent/chat', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ message: 'remote python jobs?', history: [] })
    }))

    await ask('and in Go?')
    expect(fetch).toHaveBeenLastCalledWith('/agent/chat', expect.objectContaining({
      body: JSON.stringify({
        message: 'and in Go?',
        history: [
          { role: 'user', content: 'remote python jobs?' },
          { role: 'assistant', content: REPLY.answer }
        ]
      })
    }))
  })

  test("answers show their Markdown as formatting; the user's words stay as typed", async () => {
    const answer = '**Fit:** 0 / 100 – not a good match.\n\n**Why:**\n- **Level mismatch:** senior role.\n- **Technologies:** Go.'
    vi.stubGlobal('fetch', vi.fn(async () => json({ ...REPLY, answer })))
    renderPage()

    await ask('is **this** a fit?')

    expect((await screen.findByText('Fit:')).tagName).toBe('STRONG')
    expect(screen.getByText('Technologies:').closest('li')).toBeInTheDocument()
    expect(screen.getByText('is **this** a fit?', { selector: 'p' })).toBeInTheDocument()
    // The saved conversation keeps the text the model wrote
    expect(sessionStorage.getItem('codehired:assistant')).toContain(JSON.stringify(answer).slice(1, -1))
  })

  test('a proposed save waits for Confirm, then refreshes the applications', async () => {
    const load = vi.fn(async () => {})
    useApplicationsStore.setState({ load })
    const fetch = vi.fn(async (url: string) => url.endsWith('/confirm')
      ? json({ status: 'done', summary: 'Save it', application: { id: 7, title: 'Backend Engineer', company: 'Acme' } })
      : json({
        ...REPLY,
        answer: 'Shall I save it as applied?',
        pending_actions: [{ id: 'act-1', summary: 'Save "Backend Engineer" at Acme as applied', expires_at: '2026-12-09T12:10:00+00:00' }]
      }))
    vi.stubGlobal('fetch', fetch)
    const page = renderPage()

    await ask('save the Acme one as applied')
    expect(await screen.findByText('Save "Backend Engineer" at Acme as applied')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText(/Saved\. See it in/)).toBeInTheDocument()
    expect(fetch).toHaveBeenLastCalledWith('/agent/actions/act-1/confirm', expect.objectContaining({ method: 'POST' }))
    expect(load).toHaveBeenCalled()

    // Coming back to the page doesn't offer Confirm again
    page.unmount()
    renderPage()
    expect(screen.getByText(/Saved\. See it in/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
  })

  test("when the day's budget is used up it says so, links a recorded conversation and keeps the message", async () => {
    const detail = "The demo has used today's free model budget; it resets at 00:00 UTC."
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail }, 429)))
    renderPage()

    await ask('any jobs?')

    expect(await screen.findByRole('alert')).toHaveTextContent(detail)
    expect(screen.getByRole('link', { name: /recorded conversation/ })).toHaveAttribute('href', expect.stringContaining('#ai-job-search-agent'))
    expect(screen.getByLabelText('Message to the assistant')).toHaveValue('any jobs?')
  })

  test('says when the agent is not set up', async () => {
    const detail = "The agent isn't set up on this server yet: it has no language model key."
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail }, 503)))
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: /Find remote TypeScript jobs/ }))

    expect(await screen.findByRole('alert')).toHaveTextContent(detail)
    expect(screen.queryByRole('link', { name: /recorded conversation/ })).not.toBeInTheDocument()
  })
})
