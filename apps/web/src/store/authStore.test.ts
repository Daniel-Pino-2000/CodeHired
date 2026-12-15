import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import { useAuthStore } from './authStore.ts'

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
