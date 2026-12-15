import type { AuthResponse, DeleteAccountRequest, MeResponse, User, VerifyEmailRequest } from '@codehired/shared/api'
import { create } from 'zustand'
import { deleteJson, errorStatus, getJson, postJson } from '../services/api.ts'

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
  recheck: () => Promise<void>
  login: (credentials: Credentials) => Promise<User>
  register: (registration: Registration) => Promise<User>
  logout: () => Promise<void>
}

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

  // Asks GET /auth/me again, for a tab that comes back after a while (#158): a session that ended
  // meanwhile shows as signed out before the user clicks something that needs it. An API that is
  // down changes nothing.
  recheck: async () => {
    const before = get().user
    if (!before || get().status === 'loading') return
    let user: User | null
    try {
      ;({ user } = await getJson<MeResponse>('/auth/me'))
    } catch {
      return
    }
    // A sign-out or sign-in while it was in flight wins
    if (get().user === before && user?.id !== before.id) set({ user })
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
  }
}))

// Deletes the account and all its data (DELETE /me). The caller leaves the account page first,
// then calls signOutLocally: signed out on a protected page, it would be sent to the login page.
export async function deleteAccount (password: string) {
  const body: DeleteAccountRequest = { password }
  await deleteJson<null>('/me', body)
}

// Email verification (#182). The link's token, from the /verify-email page; then the signed-in
// user (if any) is read again, so the banner goes away.
export async function verifyEmail (token: string) {
  const body: VerifyEmailRequest = { token }
  await postJson<null>('/auth/verify-email', body)
  await refreshUser()
}

// A new link for the signed-in user
export async function resendVerification () {
  await postJson<null>('/auth/resend-verification')
}

// Reads GET /auth/me again and keeps its answer, unless someone signed in or out meanwhile
export async function refreshUser () {
  const before = useAuthStore.getState().user
  if (!before) return
  try {
    const { user } = await getJson<MeResponse>('/auth/me')
    if (useAuthStore.getState().user === before) useAuthStore.setState({ user })
  } catch {
    // The API is down: the banner stays until the next page load
  }
}

// Shows the signed-out state after a 401 (the session expired). App.tsx then resets the stores
// that belong to the user.
export const signOutLocally = () => useAuthStore.setState({ user: null, status: 'ready' })

// For a request that needs the session: a 401 means it ended, so show the signed-out state.
// Returns whether it did.
export function signOutOn401 (error: unknown) {
  if (errorStatus(error) !== 401) return false
  signOutLocally()
  return true
}
