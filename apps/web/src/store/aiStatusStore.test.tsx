import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import AssistantPage from '../pages/Assistant.tsx'
import StrengthenResumePage from '../pages/StrengthenResume.tsx'
import { checkFit } from '../services/agent.ts'
import { AI_PAUSED_MESSAGE, useAiStatusStore } from './aiStatusStore.ts'
import { useAuthStore } from './authStore.ts'

// The pause switch for the AI features (#220): the agent's GET /agent/status, and the notice the
// entry points show instead of their buttons

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }
const BACK_BY = `${AI_PAUSED_MESSAGE} It should be back by December 20.`

const stubFetch = (respond: (url: string) => Response | Promise<Response>) => {
  const fetch = vi.fn(async (url: string) => await respond(url))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('aiStatusStore', () => {
  beforeEach(() => {
    useAiStatusStore.setState({ paused: false, message: AI_PAUSED_MESSAGE, checkedFor: undefined })
    useAuthStore.setState({ user: USER, status: 'ready' })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  test('is on until the agent says otherwise', () => {
    expect(useAiStatusStore.getState().paused).toBe(false)
  })

  test('takes the paused state and its notice from GET /agent/status', async () => {
    const fetch = stubFetch(() => Response.json({ ai_paused: true, message: BACK_BY, back_by: 'December 20' }))
    await useAiStatusStore.getState().load(USER.id)

    expect(fetch).toHaveBeenCalledWith('/agent/status', expect.objectContaining({ credentials: 'include' }))
    expect(useAiStatusStore.getState()).toMatchObject({ paused: true, message: BACK_BY, checkedFor: USER.id })
  })

  test('an allowlisted user gets on after signing in', async () => {
    useAiStatusStore.setState({ paused: true })
    stubFetch(() => Response.json({ ai_paused: false, message: null, back_by: null }))
    await useAiStatusStore.getState().load(USER.id)

    expect(useAiStatusStore.getState().paused).toBe(false)
  })

  test.each([
    ['is down', () => Promise.reject(new TypeError('Failed to fetch'))],
    ["doesn't run", () => new Response(null, { status: 502 })]
  ])('stays on when the agent %s', async (_, respond) => {
    stubFetch(respond)
    await useAiStatusStore.getState().load(USER.id)

    expect(useAiStatusStore.getState().paused).toBe(false)
  })

  test('a request refused with ai_paused turns the notice on, with the agent\'s words', async () => {
    stubFetch(() => Response.json({ detail: BACK_BY, code: 'ai_paused', back_by: 'December 20' }, { status: 503 }))

    await expect(checkFit('job-1')).rejects.toMatchObject({ status: 503, code: 'ai_paused', message: BACK_BY })
    expect(useAiStatusStore.getState()).toMatchObject({ paused: true, message: BACK_BY })
  })

  test('paused, the assistant shows the notice instead of the chat, signed in or not', () => {
    const fetch = stubFetch(() => new Response(null, { status: 404 }))
    useAiStatusStore.setState({ paused: true, message: BACK_BY })
    const { unmount } = render(<MemoryRouter><AssistantPage /></MemoryRouter>)

    expect(screen.getByText(BACK_BY)).toBeInTheDocument()
    expect(screen.queryByLabelText('Message to the assistant')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /recorded conversation/ })).toBeInTheDocument()
    unmount()

    useAuthStore.setState({ user: null, status: 'ready' })
    render(<MemoryRouter><AssistantPage /></MemoryRouter>)
    expect(screen.getByText(BACK_BY)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Sign in to try it' })).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('paused, strengthening shows the notice and asks the agent nothing', async () => {
    const fetch = stubFetch(() => new Response(null, { status: 404 }))
    useAiStatusStore.setState({ paused: true })
    render(<MemoryRouter><StrengthenResumePage /></MemoryRouter>)

    expect(screen.getByText(AI_PAUSED_MESSAGE)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: /Strengthen my resume/ })).toBeInTheDocument()
    // The page would read the target roles on a timer: it doesn't
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetch).not.toHaveBeenCalled()
  })

  test('back on, strengthening starts as usual', async () => {
    const fetch = stubFetch(() => new Response(null, { status: 404 }))
    render(<MemoryRouter><StrengthenResumePage /></MemoryRouter>)

    expect(screen.queryByText(AI_PAUSED_MESSAGE)).not.toBeInTheDocument()
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/agent/strengthen/questions', expect.anything()))
  })
})
