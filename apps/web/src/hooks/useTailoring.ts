import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../services/api.ts'
import { signOutOn401 } from '../store/authStore.ts'
import {
  getGapQuestions,
  getStrengthenQuestions,
  strengthenResume,
  tailorApplication,
  type GapQuestion,
  type GapQuestions,
  type StrengthenQuestions,
  type Strengthening,
  type Tailoring
} from '../services/agent.ts'
import { removeResumeFact, saveResumeFact } from '../services/resume.ts'

export type TailoringStep = 'idle' | 'asking' | 'questions' | 'writing' | 'done'

interface FlowState<Asked, Result> {
  step: TailoringStep
  // What the questions step answered with (the questions, and for strengthening the targets)
  asked: Asked | null
  questions: GapQuestion[]
  result: Result | null
  error: string | null
}

const OFFLINE = "Couldn't reach CodeHired. Check your connection and try again."
const message = (error: unknown) => (error instanceof ApiError ? error.message : OFFLINE)

type Call<T> = (options: { signal?: AbortSignal }) => Promise<T>

// Gap questions, then a result written from the resume and the answers (#135), step by step: the
// questions, then the answers saved to the profile (an emptied answer is deleted, a skipped one
// stays a gap), then the result. Nothing the agent writes is stored; leaving the page stops the
// request. `ask` and `run` must keep their identity between renders (useCallback).
function useQuestionsThenResult<Asked extends { questions: GapQuestion[] }, Result> (ask: Call<Asked>, run: Call<Result>) {
  const idle: FlowState<Asked, Result> = { step: 'idle', asked: null, questions: [], result: null, error: null }
  const [state, setState] = useState(idle)
  const controller = useRef<AbortController | null>(null)

  useEffect(() => () => controller.current?.abort(), [])

  const fresh = () => {
    controller.current?.abort()
    controller.current = new AbortController()
    return controller.current
  }

  const start = useCallback(async () => {
    const current = fresh()
    const empty: FlowState<Asked, Result> = { step: 'idle', asked: null, questions: [], result: null, error: null }
    setState({ ...empty, step: 'asking' })
    try {
      const asked = await ask({ signal: current.signal })
      setState({ ...empty, step: 'questions', asked, questions: asked.questions })
    } catch (error) {
      if (current.signal.aborted) return
      // The session ended (#158): signed out, the panel offers to sign in
      if (signOutOn401(error)) {
        setState(empty)
        return
      }
      setState({ ...empty, error: message(error) })
    }
  }, [ask])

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
      const result = await run({ signal: current.signal })
      setState({ ...state, step: 'done', questions: saved, result, error: null })
    } catch (error) {
      if (current.signal.aborted) return
      // Saving an answer goes to the API, not the agent, so it signs out here too
      if (signOutOn401(error)) {
        setState({ step: 'idle', asked: null, questions: [], result: null, error: null })
        return
      }
      setState({ ...state, step: 'questions', error: message(error) })
    }
  }, [run, state])

  // Back to the questions, with the answers given, to change them and write again
  const edit = useCallback(() => setState((current) => ({ ...current, step: 'questions', result: null, error: null })), [])

  return { ...state, start, write, edit }
}

// Tailor my application (#135): the posting's gap questions, then the cover letter and the
// suggested resume changes
export function useTailoring (jobId: string) {
  const ask = useCallback<Call<GapQuestions>>((options) => getGapQuestions(jobId, options), [jobId])
  const run = useCallback<Call<Tailoring>>((options) => tailorApplication(jobId, options), [jobId])
  return useQuestionsThenResult(ask, run)
}

// Strengthen my resume for my target roles (#135): what the top recommended jobs ask for and the
// gap questions (no model call), then the suggested resume changes
export function useStrengthening () {
  return useQuestionsThenResult<StrengthenQuestions, Strengthening>(getStrengthenQuestions, strengthenResume)
}
