import { useLocation } from 'react-router'

// What a link to a job or company page passes in router state: the page it was opened from
export interface FromState { from?: string }

// The location of the page a link sits on, to pass as the link's `state` (see FromState)
export function useFromState (): FromState {
  const { pathname, search } = useLocation()
  return { from: `${pathname}${search}` }
}
