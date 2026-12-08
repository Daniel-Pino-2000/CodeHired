import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import type { AlertFrequency, SavedSearch } from '@codehired/shared/api'
import { deleteJson, getJson, postJson, SAVED_SEARCHES_PATH, savedSearchPath } from '../services/api.ts'
import { useSources } from '../hooks/useJobs.ts'
import { describeFilters } from '../utils/filterLabels.ts'
import styles from './AlertsList.module.css'

type ListState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready', searches: SavedSearch[] }

// The signed-in user's job alerts (#22) on the account page: each one's search, how often it is
// emailed, and a button to delete it. New alerts come from "Notify me" on the search page.
export function AlertsList () {
  const { sources } = useSources()
  const [state, setState] = useState<ListState>({ status: 'loading' })
  const [failed, setFailed] = useState<string | null>(null)

  // Bumped by "Try again" to fetch the list again
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    getJson<{ data: SavedSearch[] }>(SAVED_SEARCHES_PATH, { signal: controller.signal })
      .then(({ data }) => setState({ status: 'ready', searches: data }))
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: 'error' })
      })
    return () => controller.abort()
  }, [attempt])

  const retry = () => {
    setState({ status: 'loading' })
    setAttempt((count) => count + 1)
  }

  if (state.status === 'loading') return <p className={styles.muted}>Loading your alerts…</p>
  if (state.status === 'error') {
    return (
      <p className={styles.muted}>
        Couldn't load your alerts.{' '}
        <button type='button' className={styles.linkButton} onClick={retry}>Try again</button>
      </p>
    )
  }

  const replace = (search: SavedSearch) => setState({
    status: 'ready',
    searches: state.searches.map((item) => (item.id === search.id ? search : item))
  })

  const handleFrequency = async (search: SavedSearch, frequency: AlertFrequency) => {
    setFailed(null)
    try {
      // Saving the same filters again changes the frequency of the alert
      replace(await postJson<SavedSearch>(SAVED_SEARCHES_PATH, { filters: search.filters, frequency }))
    } catch {
      setFailed("Couldn't change how often you get that alert. Try again.")
    }
  }

  const handleDelete = async (search: SavedSearch) => {
    setFailed(null)
    try {
      await deleteJson(savedSearchPath(search.id))
      setState({ status: 'ready', searches: state.searches.filter((item) => item.id !== search.id) })
    } catch {
      setFailed("Couldn't delete that alert. Try again.")
    }
  }

  if (state.searches.length === 0) {
    return (
      <p className={styles.muted}>
        No alerts yet. Search for jobs and use <strong>Notify me</strong> to get an email when new ones match.
      </p>
    )
  }

  return (
    <>
      <ul className={styles.list}>
        {state.searches.map((search) => {
          const label = describeFilters(search.filters, sources)
          return (
            <li key={search.id} className={styles.item}>
              <Link to={`/search?${new URLSearchParams(search.filters)}`} className={styles.label}>{label}</Link>
              <div className={styles.controls}>
                <select
                  className='select'
                  aria-label={`How often to email ${label}`}
                  value={search.frequency}
                  onChange={(event) => handleFrequency(search, event.target.value as AlertFrequency)}
                >
                  <option value='daily'>Daily</option>
                  <option value='weekly'>Weekly</option>
                </select>
                <button type='button' className='button button-secondary' onClick={() => handleDelete(search)} aria-label={`Delete the alert for ${label}`}>
                  Delete
                </button>
              </div>
            </li>
          )
        })}
      </ul>
      {failed && <p role='alert' className={styles.error}>{failed}</p>}
    </>
  )
}
