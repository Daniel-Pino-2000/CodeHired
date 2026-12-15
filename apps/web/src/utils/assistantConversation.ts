// The assistant's conversation, kept in sessionStorage so it survives going to a job and back
// (#184). It stays in this tab only, ends when the tab closes and is never sent to the server
// except as the history of the next message. It belongs to one user: another account in the same
// tab starts empty, and a known sign-out clears it (authStore.ts, #192), so the next person on a shared computer
// doesn't see it.
const KEY = 'codehired:assistant'

export interface StoredConversation<M> {
  messages: M[]
  // Ids of proposed saves the user already confirmed, so a Confirm button doesn't come back
  confirmed: string[]
}

export function loadConversation<M> (userId: number | string): StoredConversation<M> {
  try {
    const stored = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as ({ userId: unknown } & StoredConversation<M>) | null
    if (stored && stored.userId === userId && Array.isArray(stored.messages) && Array.isArray(stored.confirmed)) {
      return { messages: stored.messages, confirmed: stored.confirmed }
    }
  } catch {
    // Unreadable (or storage blocked): start a new conversation
  }
  return { messages: [], confirmed: [] }
}

export function saveConversation<M> (userId: number | string, conversation: StoredConversation<M>) {
  try {
    if (conversation.messages.length === 0) sessionStorage.removeItem(KEY)
    else sessionStorage.setItem(KEY, JSON.stringify({ userId, ...conversation }))
  } catch {
    // Storage full or blocked: the conversation just won't survive a page change
  }
}

export function clearConversation () {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // Storage blocked: there is nothing saved to clear
  }
}
