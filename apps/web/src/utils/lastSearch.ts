// The last search (its /search URL, with text, filters, order and page), kept for this tab, so
// "Jobs" in the header and "Back to jobs" can bring it back after a detour
const KEY = 'codehired:lastSearch'
const SEARCH_PATH = '/search'

export function saveLastSearch (search: string) {
  try {
    sessionStorage.setItem(KEY, `${SEARCH_PATH}${search}`)
  } catch {
    // Storage can be off (private mode, quota): the links then open a plain /search
  }
}

export function lastSearchPath () {
  try {
    const path = sessionStorage.getItem(KEY)
    if (path && isSearchPath(path)) return path
  } catch {
    // See above
  }
  return SEARCH_PATH
}

export function isSearchPath (path: unknown): path is string {
  return typeof path === 'string' && (path === SEARCH_PATH || path.startsWith(`${SEARCH_PATH}?`))
}
