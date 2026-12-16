import { create } from 'zustand'
import { AGENT_URL } from '../config.ts'

// Whether the AI features are paused for this user (#220): the agent's GET /agent/status, asked
// once per signed-in user by the layout. While paused, every AI entry point shows `message` instead
// of its buttons; the agent refuses those requests anyway (503 `ai_paused`). Until it answers, and
// when it can't be reached, the features show as usual: the switch is off unless the agent says so.

export const AI_PAUSED_MESSAGE = 'The AI assistant is paused while we test a new version. Everything else works as usual.'

interface AgentStatus {
  ai_paused: boolean
  message: string | null
}

interface AiStatusState {
  paused: boolean
  message: string
  // The user id (null signed out) the answer is for; undefined before the first one
  checkedFor: number | null | undefined
  load: (userId: number | null, signal?: AbortSignal) => Promise<void>
  // An agent request refused with `ai_paused`: show the notice from now on
  markPaused: (message?: string) => void
}

export const useAiStatusStore = create<AiStatusState>()((set) => ({
  paused: false,
  message: AI_PAUSED_MESSAGE,
  checkedFor: undefined,

  load: async (userId, signal) => {
    if (AGENT_URL === null) return
    let status: AgentStatus
    try {
      const response = await fetch(`${AGENT_URL}/agent/status`, { signal, credentials: 'include' })
      if (!response.ok) return
      status = await response.json() as AgentStatus
    } catch {
      return
    }
    if (signal?.aborted) return
    set({ paused: status.ai_paused, message: status.message ?? AI_PAUSED_MESSAGE, checkedFor: userId })
  },

  markPaused: (message) => set({ paused: true, message: message ?? AI_PAUSED_MESSAGE })
}))

export const useAiPaused = () => useAiStatusStore((state) => state.paused)
