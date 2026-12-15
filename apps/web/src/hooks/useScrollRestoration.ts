import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType } from 'react-router'

const STORAGE_KEY = 'codehired:scroll'
// How long to wait for a page to grow tall enough to scroll back to (lazy chunk, data)
const RESTORE_TIMEOUT_MS = 3000
// Entries kept, so the saved positions can't grow without bound
const MAX_ENTRIES = 50

function loadPositions (): Map<string, number> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]') as [string, number][]
    return new Map(saved)
  } catch {
    return new Map()
  }
}

function savePositions (positions: Map<string, number>) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...positions].slice(-MAX_ENTRIES)))
  } catch {
    // Storage off or full: positions then last only until the tab reloads
  }
}

// True when this document came from loading a URL (a link from elsewhere, a typed URL), not from
// a reload or Back/Forward. Such a load always gets the key 'default', which then holds the
// position of an earlier load in the tab: it mustn't be restored (#190).
function isFreshDocumentLoad () {
  const entry = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined
  return entry?.type === 'navigate'
}

// Scroll positions per history entry, the job of the browser in a plain site. Here pages are
// lazy-loaded and fetch their data after the URL changes, so the browser restores on an empty
// page and lands at the top. Instead: remember window.scrollY for each entry; on Back/Forward
// scroll back to it once the page is tall enough; a new page (link) starts at the top; replacing
// the URL (filters, paging) leaves the scroll alone. Needs BrowserRouter's location keys.
export function useScrollRestoration () {
  const location = useLocation()
  const navigationType = useNavigationType()
  const positions = useRef<Map<string, number>>(null)
  const currentKey = useRef(location.key)
  // The location the document loaded with (a later Back to that entry is a new object)
  const [initialLocation] = useState(location)
  const isFirstLocation = location === initialLocation
  // While restoring, the page is still short and scroll events report clamped positions: don't save them
  const restoring = useRef(false)

  // Records the scroll of whatever entry is current, and keeps it across reloads of the tab
  useEffect(() => {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
    positions.current ??= loadPositions()

    let frame = 0
    const handleScroll = () => {
      if (restoring.current || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!restoring.current) positions.current!.set(currentKey.current, window.scrollY)
      })
    }
    const handlePageHide = () => savePositions(positions.current!)

    window.addEventListener('scroll', handleScroll, { passive: true })
    window.addEventListener('pagehide', handlePageHide)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', handleScroll)
      window.removeEventListener('pagehide', handlePageHide)
      if ('scrollRestoration' in history) history.scrollRestoration = 'auto'
    }
  }, [])

  // A layout effect, so the key moves on before the browser reports the scroll of the new page
  useLayoutEffect(() => {
    currentKey.current = location.key
    positions.current ??= loadPositions()

    if (navigationType === 'PUSH') {
      if (!location.hash) window.scrollTo(0, 0)
      return
    }
    if (navigationType === 'REPLACE') return

    // POP: Back, Forward, a reload, or the first render of a freshly loaded URL
    if (isFirstLocation && isFreshDocumentLoad()) {
      positions.current.delete(location.key)
      if (!location.hash) window.scrollTo(0, 0)
      return
    }
    const target = positions.current.get(location.key) ?? 0
    if (target === 0) {
      if (!location.hash) window.scrollTo(0, 0)
      return
    }

    restoring.current = true
    const started = performance.now()
    let frame = 0
    const stop = () => {
      restoring.current = false
      cancelAnimationFrame(frame)
      window.removeEventListener('wheel', stop)
      window.removeEventListener('touchstart', stop)
      window.removeEventListener('keydown', stop)
    }
    // Tries every frame until the page is tall enough, it times out, or the user scrolls themselves
    const attempt = () => {
      const reachable = document.documentElement.scrollHeight - window.innerHeight >= target
      window.scrollTo(0, target)
      if (reachable || performance.now() - started > RESTORE_TIMEOUT_MS) {
        positions.current!.set(location.key, window.scrollY)
        stop()
      } else {
        frame = requestAnimationFrame(attempt)
      }
    }
    window.addEventListener('wheel', stop, { passive: true })
    window.addEventListener('touchstart', stop, { passive: true })
    window.addEventListener('keydown', stop)
    attempt()
    return stop
  }, [location.key, location.hash, navigationType, isFirstLocation])
}
