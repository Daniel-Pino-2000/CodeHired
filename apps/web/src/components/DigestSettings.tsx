import { useEffect, useId, useState } from 'react'
import type { DigestFrequency, DigestSettings as Settings } from '@codehired/shared/api'
import { DIGEST_SETTINGS_PATH, getJson, putJson } from '../services/api.ts'
import styles from './DigestSettings.module.css'

type State = 'loading' | 'error' | 'ready' | 'saving'

// The digest email's setting (#134): off until the user picks daily or weekly. On the Today page
// and the account page.
export function DigestSettings () {
  const id = useId()
  const [frequency, setFrequency] = useState<DigestFrequency>('off')
  const [state, setState] = useState<State>('loading')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    getJson<Settings>(DIGEST_SETTINGS_PATH, { signal: controller.signal })
      .then((settings) => {
        setFrequency(settings.frequency)
        setState('ready')
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('error')
      })
    return () => controller.abort()
  }, [])

  const handleChange = async (next: DigestFrequency) => {
    const previous = frequency
    setFrequency(next)
    setFailed(false)
    setState('saving')
    try {
      await putJson<Settings>(DIGEST_SETTINGS_PATH, { frequency: next })
    } catch {
      setFrequency(previous)
      setFailed(true)
    }
    setState('ready')
  }

  if (state === 'error') return <p className={styles.muted}>Couldn't load your digest email setting.</p>

  return (
    <div className={styles.settings}>
      <label htmlFor={id} className={styles.label}>Email me these jobs</label>
      <select
        id={id}
        className='select'
        value={frequency}
        disabled={state === 'loading' || state === 'saving'}
        onChange={(event) => handleChange(event.target.value as DigestFrequency)}
      >
        <option value='daily'>Daily</option>
        <option value='weekly'>Weekly</option>
        <option value='off'>Never</option>
      </select>
      <p className={styles.muted}>
        {frequency === 'off'
          ? 'Off: nothing is emailed.'
          : 'Only when something new matches, with a link to unsubscribe in every email.'}
      </p>
      {failed && <p role='alert' className={styles.error}>Couldn't save that. Try again.</p>}
    </div>
  )
}
