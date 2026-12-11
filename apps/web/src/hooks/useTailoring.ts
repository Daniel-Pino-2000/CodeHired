import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../services/api.ts'
import { signOutOn401 } from '../store/authStore.ts'
import { getGapQuestions, tailorApplication, type GapQuestion, type Tailoring } from '../services/agent.ts'
import { removeResumeFact, saveResumeFact } from '../services/resume.ts'

export type TailoringStep = 'idle' | 'asking' | 'questions' | 'writing' | 'done'

interface TailoringState {
  step: TailoringStep
  questions: GapQuestion[]
  result: Tailoring | null
  error: string | null
}

const IDLE: TailoringState = { step: 'idle', questions: [], result: null, error: null }

const OFFLINE = "Couldn't reach CodeHired. Check your connection and try again."
const message = (error: unknown) => (error instanceof ApiError ? error.message : OFFLINE)

// Tailor my application (#135), step by step: the gap questions, then the answers saved to the
// profile (an emptied answer is deleted, a skipped one stays a gap), then the cover letter and the
// suggested resume changes. Nothing the agent writes is stored; leaving the page stops the request.
export function useTailoring (jobId: string) {
  const [state, setState] = useState<TailoringState>(IDLE)
  const controller = useRef<AbortController | null>(null)

  useEffect(() => () => controller.current?.abort(), [])

  const fresh = () => {
    controller.current?.abort()
    controller.current = new AbortController()
    return controller.current
  }

  const start = useCallback(async () => {
    const current = fresh()
    setState({ ...IDLE, step: 'asking' })
    try {
      const { questions } = await getGapQuestions(jobId, { signal: current.signal })
      setState({ ...IDLE, step: 'questions', questions })
    } catch (error) {
      if (current.signal.aborted) return
      // The session ended (#158): signed out, the panel offers to sign in
      if (signOutOn401(error)) {
        setState(IDLE)
        return
      }
      setState({ ...IDLE, error: message(error) })
    }
  }, [jobId])

  // `answers` by topic; empty means skipped
  const write = useCallback(async (answers: Record<string, string>) => {
    const current = fresh()
    const { questions } = state
    setState({ ...state, step: 'writing', error: null })
    try {
      for (const question of questions) {
        const answer = (answers[question.topic] ?? '').trim()
        if (answer && answer !== question.answer) await saveResumeFact(question.topic, question.question, answer)
        if (!answer && question.answer) await removeResumeFact(question.topic)
      }
      const saved = questions.map((q) => ({ ...q, answer: (answers[q.topic] ?? '').trim() || null }))
      const result = await tailorApplication(jobId, { signal: current.signal })
      setState({ step: 'done', questions: saved, result, error: null })
    } catch (error) {
      if (current.signal.aborted) return
      // Saving an answer goes to the API, not the agent, so it signs out here too
      if (signOutOn401(error)) {
        setState(IDLE)
        return
      }
      setState({ ...state, step: 'questions', error: message(error) })
    }
  }, [jobId, state])

  // Back to the questions, with the answers given, to change them and write again
  const edit = useCallback(() => setState((current) => ({ ...current, step: 'questions', result: null, error: null })), [])

  return { ...state, start, write, edit }
}
