import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, errorStatus } from '../services/api.ts'
import { checkFit, type FitCheckResult } from '../services/agent.ts'

export type FitCheckStatus = 'idle' | 'loading' | 'done' | 'error'

interface FitCheckState {
  status: FitCheckStatus
  result: FitCheckResult | null
  error: string | null
}

const IDLE: FitCheckState = { status: 'idle', result: null, error: null }

// The "Am I a good fit?" check of one job, run when `check` is called. The agent's error messages
// (sign in, add skills, model busy) are written for people, so they are shown as is. Leaving the
// page stops the request.
export function useFitCheck (jobId: string) {
  const [state, setState] = useState<FitCheckState>(IDLE)
  const controller = useRef<AbortController | null>(null)

  useEffect(() => () => controller.current?.abort(), [])

  const check = useCallback(async () => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setState({ status: 'loading', result: null, error: null })

    try {
      const result = await checkFit(jobId, { signal: current.signal })
      setState({ status: 'done', result, error: null })
    } catch (error) {
      if (current.signal.aborted) return
      // The session ended: checkFit signed out, and the panel now offers to sign in
      if (errorStatus(error) === 401) {
        setState(IDLE)
        return
      }
      setState({
        status: 'error',
        result: null,
        error: error instanceof ApiError ? error.message : "Couldn't reach CodeHired. Check your connection and try again."
      })
    }
  }, [jobId])

  return { ...state, check }
}
