import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import type { ChatReply } from '../services/agent.ts'
import { AI_PAUSED_MESSAGE, useAiStatusStore } from '../store/aiStatusStore.ts'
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

// POST /agent/chat/stream's server-sent events (#235)
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const SSE = { 'Content-Type': 'text/event-stream' }

// A stream the test writes to as it goes; `close` ends it, as the server or a dropped connection would
function liveStream () {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start (c) { controller = c } })
  return {
    response: new Response(body, { headers: SSE }),
    send: (event: string, data: unknown) => controller.enqueue(encoder.encode(frame(event, data))),
    close: () => controller.close()
  }
}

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
    expect(fetch).toHaveBeenLastCalledWith('/agent/chat/stream', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ message: 'remote python jobs?', history: [] })
    }))

    await ask('and in Go?')
    expect(fetch).toHaveBeenLastCalledWith('/agent/chat/stream', expect.objectContaining({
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

  describe('the streamed answer (#235)', () => {
    test('shows each tool while it runs, then the answer as it is written, then the reply', async () => {
      const stream = liveStream()
      const fetch = vi.fn(async () => stream.response)
      vi.stubGlobal('fetch', fetch)
      renderPage()

      await ask('remote python jobs?')
      expect(fetch).toHaveBeenCalledWith('/agent/chat/stream', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Accept: 'text/event-stream' })
      }))

      stream.send('start', { chats_left_today: 4 })
      stream.send('tool', { id: 'c1', name: 'search_jobs', arguments: { technology: 'python' } })
      expect(await screen.findByText('Searching jobs…')).toBeInTheDocument()
      expect(screen.getByText(/Working on it/)).toBeInTheDocument()

      stream.send('tool_result', { id: 'c1', name: 'search_jobs', ok: true })
      expect(await screen.findByText('Searched jobs')).toBeInTheDocument()

      // Text before more tool calls is taken back
      stream.send('text', { text: 'Let me check.' })
      expect(await screen.findByText('Let me check.')).toBeInTheDocument()
      stream.send('text_reset', {})
      stream.send('text', { text: 'One remote Python job: ' })
      expect(await screen.findByText('One remote Python job:')).toBeInTheDocument()
      expect(screen.queryByText('Let me check.')).not.toBeInTheDocument()
      expect(screen.queryByText(/Working on it/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()

      stream.send('text', { text: 'Backend Engineer at Acme.' })
      stream.send('done', REPLY)
      stream.close()

      expect(await screen.findByText(REPLY.answer)).toBeInTheDocument()
      expect(screen.getByText('4 messages left today.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
      expect(screen.getAllByText('Searched jobs')).toHaveLength(1)
    })

    test('says when it waits for the free model, and when it reads the tools\' results', async () => {
      const stream = liveStream()
      vi.stubGlobal('fetch', vi.fn(async () => stream.response))
      renderPage()

      await ask('compare the newest React jobs')
      stream.send('tool', { id: 'c1', name: 'score_fit', arguments: { job_id: 'j1' } })
      stream.send('tool_result', { id: 'c1', name: 'score_fit', ok: true })
      expect(await screen.findByText('Reading the results…')).toBeInTheDocument()

      stream.send('wait', { seconds: 34 })
      expect(await screen.findByText(/The free AI model is busy: waiting (34|33) s…/)).toBeInTheDocument()
      expect(screen.queryByText('Reading the results…')).not.toBeInTheDocument()

      // The wait is over once anything else comes
      stream.send('text', { text: 'Acme fits best.' })
      expect(await screen.findByText('Acme fits best.')).toBeInTheDocument()
      expect(screen.queryByText(/waiting/)).not.toBeInTheDocument()
    })

    test('counts a wait from one reading of the clock, so it never shows a second too many', async () => {
      const stream = liveStream()
      vi.stubGlobal('fetch', vi.fn(async () => stream.response))
      renderPage()
      await ask('compare the newest React jobs')

      // A millisecond passes between any two readings (#397)
      let now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++)
      try {
        stream.send('wait', { seconds: 34 })
        expect(await screen.findByText(/The free AI model is busy: waiting/)).toHaveTextContent('waiting 34 s…')
      } finally {
        clock.mockRestore()
      }
    })

    test('Stop keeps what had arrived, marked as stopped, and aborts the request', async () => {
      const stream = liveStream()
      let signal: AbortSignal | undefined
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined
        return stream.response
      }))
      renderPage()

      await ask('remote python jobs?')
      stream.send('text', { text: 'One remote Python' })
      expect(await screen.findByText('One remote Python')).toBeInTheDocument()

      await userEvent.click(screen.getByRole('button', { name: 'Stop' }))

      expect(signal?.aborted).toBe(true)
      expect(screen.getByText('One remote Python')).toBeInTheDocument()
      expect(screen.getByText('Stopped.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      // The partial answer is part of the conversation from now on
      expect(sessionStorage.getItem('codehired:assistant')).toContain('"stopped":true')
    })

    test('Stop before any text gives the question back', async () => {
      const stream = liveStream()
      vi.stubGlobal('fetch', vi.fn(async () => stream.response))
      renderPage()

      await ask('remote python jobs?')
      stream.send('tool', { id: 'c1', name: 'search_jobs', arguments: {} })
      expect(await screen.findByText('Searching jobs…')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Stop' }))

      expect(screen.queryByText('remote python jobs?', { selector: 'p' })).not.toBeInTheDocument()
      expect(screen.getByLabelText('Message to the assistant')).toHaveValue('remote python jobs?')
      expect(screen.queryByText('Stopped.')).not.toBeInTheDocument()
    })

    test('a stream that fails midway says so and gives the question back', async () => {
      const stream = liveStream()
      vi.stubGlobal('fetch', vi.fn(async () => stream.response))
      renderPage()

      await ask('remote python jobs?')
      stream.send('text', { text: 'One remote' })
      expect(await screen.findByText('One remote')).toBeInTheDocument()
      stream.close()

      expect(await screen.findByRole('alert')).toHaveTextContent('The answer was cut off. Try again.')
      expect(screen.queryByText('One remote')).not.toBeInTheDocument()
      expect(screen.getByLabelText('Message to the assistant')).toHaveValue('remote python jobs?')
    })

    test("an error event shows the server's message", async () => {
      const body = frame('start', { chats_left_today: 3 }) + frame('error', { detail: 'Something went wrong while answering. Try again.' })
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: SSE })))
      renderPage()

      await ask('hi')

      expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong while answering. Try again.')
    })

    test('falls back to the answer in one piece where the stream is not served', async () => {
      const fetch = vi.fn(async (url: string) => url === '/agent/chat/stream' ? json({ detail: 'Not Found' }, 404) : json(REPLY))
      vi.stubGlobal('fetch', fetch)
      renderPage()

      await ask('remote python jobs?')

      expect(await screen.findByText(REPLY.answer)).toBeInTheDocument()
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/agent/chat/stream', '/agent/chat'])
      expect(fetch).toHaveBeenLastCalledWith('/agent/chat', expect.objectContaining({
        body: JSON.stringify({ message: 'remote python jobs?', history: [] })
      }))
    })

    test('a paused chat is refused before any stream, and the page shows the notice from then on', async () => {
      const fetch = vi.fn(async () => json({ detail: 'The AI features are paused.', code: 'ai_paused' }, 503))
      vi.stubGlobal('fetch', fetch)
      renderPage()

      await ask('hi')

      expect(await screen.findByText('The AI features are paused.')).toBeInTheDocument()
      expect(screen.queryByLabelText('Message to the assistant')).not.toBeInTheDocument()
      expect(fetch).toHaveBeenCalledTimes(1)
      useAiStatusStore.setState({ paused: false, message: AI_PAUSED_MESSAGE })
    })
  })
})
