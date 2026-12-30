import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation } from 'react-router'
import type { PastedPosting } from '@codehired/shared/api'
import { ApiError } from '../services/api.ts'
import { getPastedPosting, MAX_POSTING_CHARS, MIN_POSTING_CHARS, removePastedPosting, savePastedPosting } from '../services/postings.ts'
import { signOutOn401, useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import { formatDate } from '../utils/format.ts'
import styles from './PastePosting.module.css'

const OFFLINE = "Couldn't reach CodeHired. Check your connection and try again."
const messageOf = (error: unknown) => (error instanceof ApiError ? error.message : OFFLINE)

interface PastePostingProps {
  jobId: string
  // The site the preview comes from, and the original posting there
  publisher: string
  url: string
  // The text the fit check reads changed: a result on the page is out of date
  onChange: () => void
}

// On a job whose source shares only a short preview (#359), before the fit check: says that the
// check would be limited, and takes the full description from the employer's own posting. It is
// stored for this user alone. Text only: it is never rendered as HTML.
export function PastePosting ({ jobId, publisher, url, onChange }: PastePostingProps) {
  const user = useAuthStore((state) => state.user)
  const authStatus = useAuthStore((state) => state.status)
  const location = useLocation()
  // Undefined until it is known whether there is one
  const [saved, setSaved] = useState<PastedPosting | null>()
  const [text, setText] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const titleId = useId()
  const fieldId = useId()
  const hintId = useId()
  const title = useRef<HTMLHeadingElement>(null)
  const userId = user?.id

  useEffect(() => {
    if (userId === undefined) return
    const controller = new AbortController()
    getPastedPosting(jobId, controller.signal)
      .then(setSaved)
      .catch((cause: unknown) => {
        if (controller.signal.aborted || signOutOn401(cause)) return
        setSaved(null)
        setError("Couldn't check whether you pasted this posting before.")
      })
    return () => controller.abort()
  }, [jobId, userId])

  if (authStatus === 'loading') return null

  // Saves or removes; the button that had the focus is gone afterwards, so the title takes it
  async function change (action: () => Promise<PastedPosting | null>) {
    setBusy(true)
    setError(null)
    try {
      setSaved(await action())
      setText('')
      setEditing(false)
      onChange()
      title.current?.focus()
    } catch (cause) {
      if (!signOutOn401(cause)) setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  function submit (event: FormEvent) {
    event.preventDefault()
    const length = text.trim().length
    if (length < MIN_POSTING_CHARS) return setError(`Paste the whole description: at least ${MIN_POSTING_CHARS} characters.`)
    if (length > MAX_POSTING_CHARS) return setError(`That's ${length.toLocaleString('en-US')} characters. Paste at most ${MAX_POSTING_CHARS.toLocaleString('en-US')}: only the description, not the whole page.`)
    void change(() => savePastedPosting(jobId, text))
  }

  const using = user !== null && Boolean(saved) && !editing
  const original = (
    <a href={url} target='_blank' rel='noopener noreferrer'>Open the original posting ↗</a>
  )

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <h2 id={titleId} ref={title} tabIndex={-1} className={styles.title}>
        {using ? 'Using the posting you pasted' : 'Only a short preview here'}
      </h2>

      {using && saved && (
        <>
          <p className={styles.text}>
            Your fit check and tailoring read the text you pasted on {formatDate(saved.updatedAt)} instead of the
            preview. Only you can see it.
          </p>
          <div className={styles.actions}>
            <button type='button' className='button button-secondary' disabled={busy} onClick={() => { setText(saved.text); setEditing(true); setError(null) }}>
              Edit the text
            </button>
            <button type='button' className='button button-secondary' disabled={busy} onClick={() => { void change(async () => { await removePastedPosting(jobId); return null }) }}>
              {busy ? 'Removing…' : 'Remove it'}
            </button>
            {original}
          </div>
        </>
      )}

      {!using && (
        <p className={styles.text}>
          {publisher} shares only the first lines of this posting, so a fit check on it is limited: it can't see most
          of what the job asks for.
        </p>
      )}

      {!user && (
        <p className={styles.text}>
          <Link to={loginPath(location)}>Sign in</Link> to paste the full description and check that instead. {original}
        </p>
      )}

      {user && !using && saved !== undefined && (
        <form className={styles.form} onSubmit={submit} noValidate>
          <div className={styles.labelRow}>
            <label htmlFor={fieldId}>Paste the description from the employer's own posting</label>
            {original}
          </div>
          <textarea
            id={fieldId}
            className={styles.field}
            rows={6}
            // The "Edit the text" button is gone once the box opens, so the box takes the focus
            autoFocus={editing}
            value={text}
            aria-describedby={hintId}
            onChange={(event) => { setText(event.target.value); setError(null) }}
          />
          <p id={hintId} className={styles.hint}>
            Your fit check and tailoring then read this text. It's stored for you only: it isn't added to the job or
            shown to anyone else, and you can remove it at any time. The fit check reads the first 8,000 characters.
          </p>
          <div className={styles.actions}>
            <button type='submit' className='button button-secondary' disabled={busy}>
              {busy ? 'Saving…' : 'Use this text'}
            </button>
            {editing && (
              <button type='button' className='button button-secondary' disabled={busy} onClick={() => { setEditing(false); setText(''); setError(null); title.current?.focus() }}>
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {error && <p role='alert' className={styles.error}>{error}</p>}
    </section>
  )
}
