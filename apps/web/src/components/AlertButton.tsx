import { useState } from 'react'
import { Link, useLocation } from 'react-router'
import type { SavedSearch } from '@codehired/shared/api'
import { errorStatus, postJson, SAVED_SEARCHES_PATH } from '../services/api.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import styles from './AlertButton.module.css'

function BellIcon () {
  return (
    <svg className={styles.icon} viewBox='0 0 24 24' width='18' height='18' aria-hidden='true'>
      <path
        d='M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16Zm4 4a2 2 0 0 0 4 0'
        fill='none'
        stroke='currentColor'
        strokeWidth='1.8'
        strokeLinecap='round'
        strokeLinejoin='round'
      />
    </svg>
  )
}

type State = { status: 'idle' | 'saving' } | { status: 'saved', search: SavedSearch } | { status: 'error', message: string }

// "Notify me": saves the search page's filters as a job alert (#22), emailed once a day when new
// jobs match. Give it a `key` that changes with the filters, so a new search starts over.
// Signed out, it is a link to the login page that brings you back.
export function AlertButton ({ filters }: { filters: Record<string, string> }) {
  const user = useAuthStore((state) => state.user)
  const authStatus = useAuthStore((state) => state.status)
  const location = useLocation()
  const [state, setState] = useState<State>({ status: 'idle' })

  if (authStatus === 'loading') return null
  const hasFilters = Object.keys(filters).length > 0

  if (!user) {
    return (
      <Link to={loginPath(location)} className={`button button-secondary ${styles.button}`}>
        <BellIcon />
        Sign in to get alerts
      </Link>
    )
  }

  if (state.status === 'saved') {
    return (
      <p className={styles.saved} role='status'>
        <BellIcon />
        <span>
          Alert on: {state.search.frequency === 'weekly' ? 'a weekly' : 'a daily'} email when new jobs match.{' '}
          <Link to='/account#alerts'>Manage alerts</Link>
        </span>
      </p>
    )
  }

  const handleClick = async () => {
    setState({ status: 'saving' })
    try {
      const search = await postJson<SavedSearch>(SAVED_SEARCHES_PATH, { filters })
      setState({ status: 'saved', search })
    } catch (error) {
      // A 409 says how many alerts are allowed; a session that expired shows the sign-in link
      const message = errorStatus(error) === 409 && error instanceof Error
        ? error.message
        : "Couldn't turn on the alert. Try again."
      setState({ status: 'error', message })
    }
  }

  return (
    <span className={styles.wrapper}>
      <button
        type='button'
        className={`button button-secondary ${styles.button}`}
        onClick={handleClick}
        disabled={!hasFilters || state.status === 'saving'}
        aria-busy={state.status === 'saving'}
        title={hasFilters ? 'Get an email when new jobs match this search' : 'Pick a filter first'}
      >
        <BellIcon />
        Notify me
      </button>
      {state.status === 'error' && <span role='alert' className={styles.error}>{state.message}</span>}
    </span>
  )
}
