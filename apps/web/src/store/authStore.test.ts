import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import { ApiError } from '../services/api.ts'
import { signOutOn401, useAuthStore } from './authStore.ts'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('recheck (#158)', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => { vi.unstubAllGlobals() })

  test('signs out when the session ended', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ user: null })))
    await useAuthStore.getState().recheck()
    expect(useAuthStore.getState().user).toBeNull()
  })

  test('keeps the user while the session lasts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ user: { ...USER } })))
    await useAuthStore.getState().recheck()
    expect(useAuthStore.getState().user).toBe(USER)
  })

  test('changes nothing when the API is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await useAuthStore.getState().recheck()
    expect(useAuthStore.getState().user).toBe(USER)
  })

  test('calls nothing when signed out', async () => {
    useAuthStore.setState({ user: null })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await useAuthStore.getState().recheck()
    expect(fetch).not.toHaveBeenCalled()
  })
})

// The assistant's conversation is cleared on a known sign-out only, never because GET /auth/me
// failed or was cut off by leaving the page (#192)
describe('the saved assistant conversation (#192)', () => {
  const KEY = 'codehired:assistant'
  const saved = () => sessionStorage.getItem(KEY)

  beforeEach(() => {
    sessionStorage.setItem(KEY, JSON.stringify({ userId: USER.id, messages: [{ role: 'user', content: 'Hi' }], confirmed: [] }))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    sessionStorage.clear()
  })

  test('stays when GET /auth/me fails or is cut off', async () => {
    useAuthStore.setState({ user: null, status: 'loading' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('The user aborted a request.', 'AbortError') }))
    await useAuthStore.getState().fetchMe()
    expect(useAuthStore.getState().status).toBe('ready')
    expect(saved()).not.toBeNull()
  })

  test('stays when GET /auth/me answers with a server error', async () => {
    useAuthStore.setState({ user: null, status: 'loading' })
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Down' }, 503)))
    await useAuthStore.getState().fetchMe()
    expect(saved()).not.toBeNull()
  })

  test('stays when GET /auth/me answers with the user', async () => {
    useAuthStore.setState({ user: null, status: 'loading' })
    vi.stubGlobal('fetch', vi.fn(async () => json({ user: USER })))
    await useAuthStore.getState().fetchMe()
    expect(useAuthStore.getState().user).toEqual(USER)
    expect(saved()).not.toBeNull()
  })

  test('is cleared when GET /auth/me answers { user: null }', async () => {
    useAuthStore.setState({ user: null, status: 'loading' })
    vi.stubGlobal('fetch', vi.fn(async () => json({ user: null })))
    await useAuthStore.getState().fetchMe()
    expect(saved()).toBeNull()
  })

  test('is cleared on log out', async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    await useAuthStore.getState().logout()
    expect(useAuthStore.getState().user).toBeNull()
    expect(saved()).toBeNull()
  })

  test('is cleared after a 401', () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    expect(signOutOn401(new ApiError('Unauthorized', 401))).toBe(true)
    expect(saved()).toBeNull()
  })

  test('is cleared when a recheck finds the session ended, and kept when the API is down', async () => {
    useAuthStore.setState({ user: USER, status: 'ready' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await useAuthStore.getState().recheck()
    expect(saved()).not.toBeNull()

    vi.stubGlobal('fetch', vi.fn(async () => json({ user: null })))
    await useAuthStore.getState().recheck()
    expect(saved()).toBeNull()
  })
})
