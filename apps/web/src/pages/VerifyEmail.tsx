import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { asError, errorStatus, ApiError } from '../services/api.ts'
import { resendVerification, useAuthStore, verifyEmail } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import styles from './Unsubscribe.module.css'

type Status = 'verifying' | 'done' | 'expired' | 'invalid' | 'error'
type ResendStatus = 'idle' | 'sending' | 'sent' | 'error'

// The link of a verification email (#182), `/verify-email?token=...`. The page POSTs the token, so
// a mail scanner that opens the link can't use it up (it runs no scripts), and the token stays
// out of the API's access logs. Works signed out too: the link may be opened on another device.
export default function VerifyEmailPage () {
  const [searchParams] = useSearchParams()
  const [token] = useState(() => searchParams.get('token') ?? '')
  const [status, setStatus] = useState<Status>(token ? 'verifying' : 'invalid')
  const user = useAuthStore((state) => state.user)
  const authReady = useAuthStore((state) => state.status === 'ready')
  // A token works once: StrictMode's second effect run must not send it again
  const sent = useRef(false)

  useEffect(() => {
    if (!token || sent.current) return
    sent.current = true
    // Out of the address bar and history once read
    window.history.replaceState(window.history.state, '', '/verify-email')
    verifyEmail(token)
      .then(() => setStatus('done'))
      .catch((error: unknown) => {
        const code = error instanceof ApiError ? error.code : undefined
        setStatus(code === 'token_expired' ? 'expired' : code === 'token_invalid' || errorStatus(error) === 400 ? 'invalid' : 'error')
      })
  }, [token])

  // A link used twice by someone who has verified since says so instead of failing
  const alreadyVerified = status === 'invalid' && user?.emailVerified

  return (
    <section className={`container ${styles.page}`}>
      <title>Verify your email · CodeHired</title>
      <h1>Verify your email</h1>

      {status === 'verifying' && <p className={styles.message} role='status'>Verifying…</p>}
      {(status === 'done' || alreadyVerified) && (
        <>
          <p className={styles.message} role='status'>
            Your email is verified. Job alerts, the daily digest and the AI features are on.
          </p>
          <Link to='/' className='button button-primary'>Find jobs</Link>
        </>
      )}
      {(status === 'expired' || (status === 'invalid' && !alreadyVerified)) && (
        <>
          <p className={styles.message} role='alert'>
            {status === 'expired'
              ? 'This link has expired: links work for 24 hours.'
              : "This link isn't valid or was already used."}
          </p>
          {authReady && <SendNewLink signedIn={user !== null} />}
        </>
      )}
      {status === 'error' && (
        <p className={styles.message} role='alert'>
          Couldn't verify your email right now. Open the link again in a few minutes.
        </p>
      )}
    </section>
  )
}

// Signed in, a button that emails a new link; signed out, the way to sign in first
function SendNewLink ({ signedIn }: { signedIn: boolean }) {
  const [status, setStatus] = useState<ResendStatus>('idle')
  const [error, setError] = useState('')

  if (!signedIn) {
    return (
      <Link to={loginPath({ pathname: '/', search: '' })} className='button button-primary'>
        Sign in to send a new link
      </Link>
    )
  }

  const handleClick = async () => {
    setStatus('sending')
    try {
      await resendVerification()
      setStatus('sent')
    } catch (caught) {
      setError(asError(caught).message)
      setStatus('error')
    }
  }

  if (status === 'sent') return <p className={styles.message} role='status'>Sent. Check your inbox, and your spam folder, for the new link.</p>
  return (
    <>
      <button
        type='button'
        className='button button-primary'
        onClick={handleClick}
        disabled={status === 'sending'}
        aria-busy={status === 'sending'}
      >
        Send a new link
      </button>
      {status === 'error' && <p role='alert' className={styles.error}>{error}</p>}
    </>
  )
}
