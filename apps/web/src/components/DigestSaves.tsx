import { useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import type { DigestSave } from '@codehired/shared/api'
import { confirmAction } from '../services/agent.ts'
import { ApiError, deleteJson, digestSavePath } from '../services/api.ts'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import styles from './DigestSaves.module.css'

type State =
  | { status: 'idle' | 'saving' | 'done' | 'dismissing' }
  | { status: 'error', message: string }

const failure = (error: unknown) => error instanceof ApiError ? error.message : "Couldn't reach CodeHired. Try again."

// One suggested save: nothing is saved until the user clicks Confirm here, which goes through the
// agent's confirm as a save the chat proposed does
function SaveItem ({ save, onDismissed }: { save: DigestSave, onDismissed: (id: string) => void }) {
  const [state, setState] = useState<State>({ status: 'idle' })
  const loadApplications = useApplicationsStore((store) => store.load)
  const busy = state.status === 'saving' || state.status === 'dismissing'

  const confirm = async () => {
    setState({ status: 'saving' })
    try {
      await confirmAction(save.id)
      setState({ status: 'done' })
      // The job pages and the applications list show the new entry
      loadApplications()
    } catch (error) {
      setState({ status: 'error', message: failure(error) })
    }
  }

  const dismiss = async () => {
    setState({ status: 'dismissing' })
    try {
      await deleteJson(digestSavePath(save.id))
      onDismissed(save.id)
    } catch (error) {
      setState({ status: 'error', message: failure(error) })
    }
  }

  return (
    <li className={styles.item}>
      <p><Link to={`/jobs/${encodeURIComponent(save.jobId)}`}>{save.title}</Link> <span className={styles.muted}>at {save.company}</span></p>
      <p className={styles.summary}>{save.summary}</p>
      {state.status === 'done'
        ? <p className={styles.saved}>Saved. See it in <Link to='/applications'>your applications</Link>.</p>
        : (
          <p className={styles.actions}>
            <button type='button' className='button button-primary' onClick={confirm} disabled={busy} aria-label={`Confirm: ${save.summary}`}>
              {state.status === 'saving' ? 'Saving…' : 'Confirm'}
            </button>
            <button type='button' className='button button-secondary' onClick={dismiss} disabled={busy} aria-label={`Not now: ${save.summary}`}>
              Not now
            </button>
          </p>
          )}
      {state.status === 'error' && <p role='alert' className={styles.error}>{state.message}</p>}
    </li>
  )
}

// "Saves to confirm" (#134): the saves the digest suggested. The email links here (/today#saves);
// a link can't save anything, since mail clients open links on their own.
export function DigestSaves ({ saves }: { saves: DigestSave[] }) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const headingId = useId()
  const ref = useRef<HTMLElement>(null)
  const { hash } = useLocation()
  const shown = saves.filter(({ id }) => !dismissed.has(id))

  // The page loads before the list: scroll to it once it's there
  useEffect(() => {
    if (hash === '#saves' && saves.length > 0) ref.current?.scrollIntoView?.({ block: 'start' })
  }, [hash, saves.length])

  if (shown.length === 0) return null
  return (
    <section id='saves' ref={ref} className={styles.section} aria-labelledby={headingId}>
      <h2 id={headingId}>Saves to confirm</h2>
      <p className={styles.muted}>Your digest suggests saving these jobs to your applications. Nothing is saved until you confirm.</p>
      <ul className={styles.list}>
        {shown.map((save) => (
          <SaveItem key={save.id} save={save} onDismissed={(id) => setDismissed((old) => new Set(old).add(id))} />
        ))}
      </ul>
    </section>
  )
}
