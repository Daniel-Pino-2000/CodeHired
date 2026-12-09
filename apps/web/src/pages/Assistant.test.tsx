import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ChatReply } from '../services/agent.ts'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import AssistantPage from './Assistant.tsx'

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

const renderPage = () => render(<MemoryRouter><AssistantPage /></MemoryRouter>)

async function ask (text: string) {
  await userEvent.type(screen.getByLabelText('Message to the assistant'), text)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
}

describe('AssistantPage', () => {
  afterEach(() => { vi.unstubAllGlobals() })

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
    renderPage()

    await ask('save the Acme one as applied')
    expect(await screen.findByText('Save "Backend Engineer" at Acme as applied')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await screen.findByText(/Saved\. See it in/)).toBeInTheDocument()
    expect(fetch).toHaveBeenLastCalledWith('/agent/actions/act-1/confirm', expect.objectContaining({ method: 'POST' }))
    expect(load).toHaveBeenCalled()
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
