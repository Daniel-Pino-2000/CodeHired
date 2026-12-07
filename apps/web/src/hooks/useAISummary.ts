import { useCallback, useEffect, useRef, useState } from 'react'
import { aiSummaryPath, ApiError, streamText } from '../services/api.ts'

export type AISummaryStatus = 'idle' | 'loading' | 'done' | 'error'

interface AISummaryState {
  status: AISummaryStatus
  // What has arrived so far; the whole summary once `done`
  text: string
  error: string | null
}

const IDLE: AISummaryState = { status: 'idle', text: '', error: null }

// The AI summary of a job (GET /ai/summary/:jobId), fetched when `summarize` is called and shown
// as it streams in. The API's error messages (rate limit, quota, not set up) are written for
// people, so they are shown as is. Leaving the page stops the request.
export function useAISummary (jobId: string) {
  const [state, setState] = useState<AISummaryState>(IDLE)
  const controller = useRef<AbortController | null>(null)

  useEffect(() => () => controller.current?.abort(), [])

  const summarize = useCallback(async () => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setState({ status: 'loading', text: '', error: null })

    try {
      await streamText(aiSummaryPath(jobId), (piece) => {
        setState((previous) => ({ ...previous, text: previous.text + piece }))
      }, { signal: current.signal })
      setState((previous) => ({ ...previous, status: 'done' }))
    } catch (error) {
      if (current.signal.aborted) return
      // Part of a summary could read as a whole one, so it is dropped
      setState((previous) => ({
        status: 'error',
        text: '',
        error: error instanceof ApiError
          ? error.message
          : previous.text ? 'The summary was cut off. Try again.' : "Couldn't reach CodeHired. Check your connection and try again."
      }))
    }
  }, [jobId])

  return { ...state, summarize }
}
