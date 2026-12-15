import { useState } from 'react'
import { useLocation } from 'react-router'
import { asError } from '../services/api.ts'
import { resendVerification, useAuthStore } from '../store/authStore.ts'
import styles from './VerifyEmailBanner.module.css'

type Status = 'idle' | 'sending' | 'sent' | 'error'

// `December 28`, in UTC like the stored time
const formatDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' })

// Under the header on every page until the signed-in user verifies their email (#182). Accounts
// made before verification existed have until `verifyBy`; new ones get alerts, the digest and the
// AI features once they verify.
export function VerifyEmailBanner () {
  const user = useAuthStore((state) => state.user)
  const { pathname } = useLocation()
  const [status, setStatus] = useState<Status>('idle')
  const [error, setError] = useState('')

  // The verify page says it all itself
  if (!user || user.emailVerified || pathname === '/verify-email') return null

  const handleResend = async () => {
    setStatus('sending')
    try {
      await resendVerification()
      setStatus('sent')
    } catch (caught) {
      setError(asError(caught).message)
      setStatus('error')
    }
  }

  const what = user.verificationRequired
    ? 'Verify your email to get job alerts and the daily digest, and to use the AI features.'
    : `Verify your email by ${formatDay(user.verifyBy!)} to keep job alerts, the daily digest and the AI features.`

  return (
    <section className={styles.banner} aria-label='Email verification'>
      <div className={`container ${styles.inner}`}>
        <p className={styles.text}>
          {what} Check your inbox, and your spam folder, for the link we sent to <strong>{user.email}</strong>.
        </p>
        {status === 'sent'
          ? <p className={styles.status} role='status'>Sent. Check your inbox and your spam folder.</p>
          : (
            <button
              type='button'
              className={`button button-secondary ${styles.button}`}
              onClick={handleResend}
              disabled={status === 'sending'}
              aria-busy={status === 'sending'}
            >
              Send a new link
            </button>
            )}
        {status === 'error' && <p className={styles.error} role='alert'>{error}</p>}
      </div>
    </section>
  )
}
