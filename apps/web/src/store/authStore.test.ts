import type { User } from '@codehired/shared/api'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { sendChat } from '../services/agent.ts'
import { getJson, postJson } from '../services/api.ts'
import { useAuthStore } from './authStore.ts'

const ADA: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00Z' }
const BEN: User = { ...ADA, id: 2, name: 'Ben', email: 'ben@example.com' }

const answer = (status: number, body: unknown = { error: 'Sign in to continue' }) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }))

// A session that ended while the page was open (#158)
describe('a session that ended', () => {
  beforeEach(() => { useAuthStore.setState({ user: ADA, status: 'ready' }) })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  test('a 401 from the API signs the page out', async () => {
    vi.stubGlobal('fetch', answer(401))
    await expect(getJson('/me/recommendations')).rejects.toThrow('Sign in to continue')
    expect(useAuthStore.getState().user).toBeNull()
  })

  test('a 401 from the agent signs the page out', async () => {
    vi.stubGlobal('fetch', answer(401, { detail: 'Sign in to chat with the agent.' }))
    await expect(sendChat('hi', [])).rejects.toThrow('Sign in to chat with the agent.')
    expect(useAuthStore.getState().user).toBeNull()
  })

  test('a wrong password at login is not a session that ended', async () => {
    vi.stubGlobal('fetch', answer(401, { error: 'Invalid email or password' }))
    await expect(postJson('/auth/login', {})).rejects.toThrow()
    expect(useAuthStore.getState().user).toEqual(ADA)
  })

  test('other errors keep the user', async () => {
    vi.stubGlobal('fetch', answer(500, { error: 'Something went wrong' }))
    await expect(getJson('/me/profile')).rejects.toThrow()
    expect(useAuthStore.getState().user).toEqual(ADA)
  })
})

describe('refreshSession', () => {
  // Each test starts well past the last check, so the once-a-minute limit never carries over
  let now = Date.parse('2026-12-11T12:00:00Z')
  beforeEach(() => {
    now += 10 * 60_000
    vi.useFakeTimers({ now, toFake: ['Date'] })
    useAuthStore.setState({ user: ADA, status: 'ready' })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  test('signs out when GET /auth/me says nobody is signed in', async () => {
    vi.stubGlobal('fetch', answer(200, { user: null }))
    await useAuthStore.getState().refreshSession()
    expect(useAuthStore.getState().user).toBeNull()
  })

  test('takes the account another tab signed in as', async () => {
    vi.stubGlobal('fetch', answer(200, { user: BEN }))
    await useAuthStore.getState().refreshSession()
    expect(useAuthStore.getState().user).toEqual(BEN)
  })

  test('keeps the same user object, and asks at most once a minute', async () => {
    const fetch = answer(200, { user: { ...ADA } })
    vi.stubGlobal('fetch', fetch)
    await useAuthStore.getState().refreshSession()
    await useAuthStore.getState().refreshSession()
    expect(useAuthStore.getState().user).toBe(ADA)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test('keeps the user when the API is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await useAuthStore.getState().refreshSession()
    expect(useAuthStore.getState().user).toEqual(ADA)
  })

  test('asks nothing while signed out', async () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await useAuthStore.getState().refreshSession()
    expect(fetch).not.toHaveBeenCalled()
  })
})
