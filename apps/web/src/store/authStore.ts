import type { AuthResponse, DeleteAccountRequest, MeResponse, User } from '@codehired/shared/api'
import { create } from 'zustand'
import { deleteJson, getJson, onSessionEnded, postJson } from '../services/api.ts'

export interface Credentials {
  email: string
  password: string
}

export interface Registration extends Credentials {
  name: string
}

interface AuthState {
  user: User | null
  // 'loading' until GET /auth/me has answered once
  status: 'loading' | 'ready'
  fetchMe: () => Promise<void>
  login: (credentials: Credentials) => Promise<User>
  register: (registration: Registration) => Promise<User>
  logout: () => Promise<void>
  // Asks GET /auth/me again (when the tab comes back into view), at most once a minute
  refreshSession: () => Promise<void>
}

const REFRESH_INTERVAL_MS = 60_000
let lastRefresh = 0

// The signed-in user. The session itself is an httpOnly cookie the browser sends on its own; this
// store only remembers who it belongs to. `status` is 'loading' until GET /auth/me has answered
// once, so protected pages wait instead of sending a signed-in user to the login page on refresh.
export const useAuthStore = create<AuthState>()((set, get) => ({
  user: null,
  status: 'loading',

  fetchMe: async () => {
    let user: User | null = null
    try {
      ;({ user } = await getJson<MeResponse>('/auth/me'))
    } catch {
      // The API is down: show the signed-out state
    }
    // A login or register that finished first wins over this older answer
    if (get().status === 'loading') set({ user, status: 'ready' })
  },

  login: async ({ email, password }) => {
    const { user } = await postJson<AuthResponse>('/auth/login', { email, password })
    set({ user, status: 'ready' })
    return user
  },

  register: async ({ name, email, password }) => {
    const { user } = await postJson<AuthResponse>('/auth/register', { name, email, password })
    set({ user, status: 'ready' })
    return user
  },

  logout: async () => {
    try {
      await postJson<null>('/auth/logout')
    } finally {
      set({ user: null, status: 'ready' })
    }
  },

  // A tab left open finds out the session ended, or that another tab signed in as someone else,
  // before the user clicks something that needs it (#158)
  refreshSession: async () => {
    const { user, status } = get()
    if (status !== 'ready' || !user || Date.now() - lastRefresh < REFRESH_INTERVAL_MS) return
    lastRefresh = Date.now()
    let current: User | null
    try {
      ;({ user: current } = await getJson<MeResponse>('/auth/me'))
    } catch {
      // The API is down: keep the user, the next request will tell
      return
    }
    // A login or logout that finished meanwhile wins over this answer
    if (get().user === user && current?.id !== user.id) set({ user: current })
  }
}))

// Deletes the account and all its data (DELETE /me). The caller leaves the account page first,
// then calls signOutLocally: signed out on a protected page, it would be sent to the login page.
export async function deleteAccount (password: string) {
  const body: DeleteAccountRequest = { password }
  await deleteJson<null>('/me', body)
}

// Shows the signed-out state after a 401 (the session expired). App.tsx then resets the stores
// that belong to the user.
export const signOutLocally = () => useAuthStore.setState({ user: null, status: 'ready' })

// Any request that finds the session gone signs out here, so the page shows the signed-out state
onSessionEnded(signOutLocally)
