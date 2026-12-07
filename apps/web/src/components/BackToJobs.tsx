import type { MouseEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import type { FromState } from '../hooks/useFromState.ts'
import { isSearchPath, lastSearchPath } from '../utils/lastSearch.ts'

// "← Back to jobs": returns to the search this page was opened from, with its text, filters,
// order and page. Opened straight from the search, it goes back in history, so the browser's
// Back and this link land on the same entry (and scroll position). Otherwise it opens the last
// search of this tab, or a plain /search.
export function BackToJobs ({ className }: { className?: string }) {
  const location = useLocation()
  const navigate = useNavigate()
  const from = (location.state as FromState | null)?.from
  const cameFromSearch = isSearchPath(from)
  const to = cameFromSearch ? from : lastSearchPath()

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // Let modified clicks (new tab, new window) through to the plain link
    if (!cameFromSearch || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(-1)
  }

  return <Link to={to} className={className} onClick={handleClick}>← Back to jobs</Link>
}
