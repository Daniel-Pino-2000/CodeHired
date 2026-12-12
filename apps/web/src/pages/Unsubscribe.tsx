import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { digestUnsubscribePath, errorStatus, postJson, unsubscribePath } from '../services/api.ts'
import styles from './Unsubscribe.module.css'

type Status = 'idle' | 'sending' | 'done' | 'gone' | 'error'

// The unsubscribe link of a job alert email (#22), `/unsubscribe?token=...`, and of the digest
// email (#134), `/unsubscribe?digest=...`. It asks before unsubscribing, because mail clients and
// link scanners open links on their own. No sign-in needed: the token is the alert's or digest's.
export default function UnsubscribePage () {
  const [searchParams] = useSearchParams()
  const digestToken = searchParams.get('digest') ?? ''
  const isDigest = digestToken !== ''
  const token = isDigest ? digestToken : searchParams.get('token') ?? ''
  const [status, setStatus] = useState<Status>(token ? 'idle' : 'gone')

  const handleClick = async () => {
    setStatus('sending')
    try {
      await postJson(isDigest ? digestUnsubscribePath(token) : unsubscribePath(token))
      setStatus('done')
    } catch (error) {
      setStatus(errorStatus(error) === 404 ? 'gone' : 'error')
    }
  }

  return (
    <section className={`container ${styles.page}`}>
      <title>Unsubscribe · CodeHired</title>
      <h1>{isDigest ? 'Job digest emails' : 'Job alert emails'}</h1>

      {status === 'done' && (
        <p className={styles.message} role='status'>
          {isDigest ? "Done: you won't get the job digest any more." : "Done: you won't get emails for this alert any more."}
        </p>
      )}
      {status === 'gone' && (
        <p className={styles.message}>
          {isDigest ? 'The digest was already turned off, or the link is incomplete.' : 'This alert was already removed, or the link is incomplete.'}
        </p>
      )}
      {(status === 'idle' || status === 'sending' || status === 'error') && (
        <>
          <p className={styles.message}>
            {isDigest ? 'Stop the job digest emails? Your job alerts stay on.' : 'Stop the emails for this job alert? Your other alerts stay on.'}
          </p>
          <button
            type='button'
            className='button button-primary'
            onClick={handleClick}
            disabled={status === 'sending'}
            aria-busy={status === 'sending'}
          >
            Unsubscribe
          </button>
          {status === 'error' && <p role='alert' className={styles.error}>Couldn't unsubscribe. Try again.</p>}
        </>
      )}

      <p className={styles.more}>
        Signed in, you can see and change all your emails on your <Link to={isDigest ? '/account#digest' : '/account#alerts'}>account</Link>.
      </p>
    </section>
  )
}
