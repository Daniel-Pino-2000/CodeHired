import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { errorStatus } from '../services/api.ts'
import { deleteAccount, signOutLocally } from '../store/authStore.ts'
import { Field } from './Field.tsx'
import styles from './DeleteAccount.module.css'

// Everything DELETE /me removes, in the user's words (the README's "Your data" lists the same)
const DELETED = [
  'Your account: name, email and password',
  'Your profile, and the resume file you uploaded with the text read from it',
  'Your answers to the assistant\'s questions about your experience',
  'Your saved jobs and tracked applications',
  'Your job alerts'
]

// "Delete my account" on the account page (#152). The first button only opens the confirmation,
// which names what goes and asks for the password again.
export function DeleteAccount () {
  const id = useId()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  // Set once the account is gone. Signing out waits until this page has left: navigate() runs as a
  // transition, so signing out first would let ProtectedRoute send the user to the login page.
  const deleted = useRef(false)
  useEffect(() => () => {
    if (deleted.current) signOutLocally()
  }, [])

  const close = () => {
    setOpen(false)
    setPassword('')
    setError(null)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!password) return setError('Type your password to delete your account')
    setError(null)
    setDeleting(true)
    try {
      await deleteAccount(password)
    } catch (caught) {
      setDeleting(false)
      const status = errorStatus(caught)
      if (status === 401) {
        // The session ended meanwhile: nothing was deleted
        signOutLocally()
        return
      }
      setError(status === 403
        ? 'Wrong password'
        : status === 429
          ? 'Too many attempts. Try again in 15 minutes.'
          : caught instanceof Error && status !== undefined ? caught.message : "Couldn't delete your account. Try again.")
      return
    }
    deleted.current = true
    navigate('/', { replace: true })
  }

  if (!open) {
    return (
      <button type='button' className={`button button-secondary ${styles.danger}`} onClick={() => setOpen(true)}>
        Delete my account
      </button>
    )
  }

  return (
    <form className={styles.confirm} onSubmit={handleSubmit} aria-labelledby={`${id}-title`} noValidate>
      <p id={`${id}-title`} className={styles.title}>Delete your account and everything in it?</p>
      <p>This deletes, for good:</p>
      <ul className={styles.list}>
        {DELETED.map((item) => <li key={item}>{item}</li>)}
      </ul>
      <p className={styles.warning}>It can't be undone, and nothing can be recovered afterwards.</p>
      <Field
        label='Your password'
        type='password'
        autoComplete='current-password'
        value={password}
        onChange={(event) => {
          setPassword(event.target.value)
          setError(null)
        }}
        error={error ?? undefined}
        autoFocus
      />
      <div className={styles.actions}>
        <button type='submit' className={`button ${styles.danger} ${styles.solid}`} disabled={deleting} aria-busy={deleting}>
          {deleting ? 'Deleting…' : 'Delete my account for good'}
        </button>
        <button type='button' className='button button-secondary' onClick={close} disabled={deleting}>Cancel</button>
      </div>
    </form>
  )
}
