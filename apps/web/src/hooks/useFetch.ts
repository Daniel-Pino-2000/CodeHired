import { useEffect, useState } from 'react'
import { getJson } from '../services/api.ts'

interface FetchResult<T> {
  // The path `data` or `error` belongs to
  path: string | null
  data: T | null
  error: Error | null
}

// The last few answers, by path. Going back to a page shows its results at once (so the scroll
// position can be restored) while they are fetched again in the background.
const CACHE_SIZE = 20
const cache = new Map<string, unknown>()

function remember (path: string, data: unknown) {
  // Re-inserted, so the Map's order is least recently used first
  cache.delete(path)
  cache.set(path, data)
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
}

// For tests
export function clearFetchCache () {
  cache.clear()
}

// Fetches `path` from the API whenever it changes. `T` is what the route answers with. While a
// new request is in flight the previous data is kept, so lists don't flash empty between pages,
// or a cached answer for the new path is shown, if there is one.
export function useFetch<T> (path: string) {
  const [result, setResult] = useState<FetchResult<T>>({ path: null, data: null, error: null })

  useEffect(() => {
    const controller = new AbortController()

    getJson<T>(path, { signal: controller.signal })
      .then((data) => {
        remember(path, data)
        setResult({ path, data, error: null })
      })
      .catch((error: Error) => {
        if (error.name !== 'AbortError') setResult({ path, data: null, error })
      })

    return () => controller.abort()
  }, [path])

  if (result.path !== path && cache.has(path)) {
    return { data: cache.get(path) as T, error: null, loading: false }
  }

  const loading = result.path !== path

  return {
    data: result.data,
    error: loading ? null : result.error,
    loading
  }
}
