import { useId } from 'react'
import { useAISummary } from '../hooks/useAISummary.ts'
import styles from './AISummary.module.css'

// The API asks the model for five `Label: value` lines (apps/api/src/ai/summary.ts)
const LINE = /^(Role|Stack|Requirements|Salary|Red flags):\s*(.*)$/i
const NO_RED_FLAGS = /^(none|none found|not stated)\.?$/i

// Plain text from the model, shown as text (React escapes it), never as HTML. Lines are bolded by
// label as they stream in.
function SummaryText ({ text }: { text: string }) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
  return lines.map((line, index) => {
    const match = LINE.exec(line)
    if (!match) return <p key={index}>{line}</p>
    const [, label = '', value = ''] = match
    const warning = label.toLowerCase() === 'red flags' && value !== '' && !NO_RED_FLAGS.test(value)
    return (
      <p key={index} className={warning ? styles.warning : undefined}>
        <strong>{label}:</strong> {value}
      </p>
    )
  })
}

export function AISummary ({ jobId }: { jobId: string }) {
  const { status, text, error, summarize } = useAISummary(jobId)
  const titleId = useId()
  const loading = status === 'loading'

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <div className={styles.heading}>
        <h2 id={titleId} className={styles.title}>AI summary</h2>
        {status !== 'done' && (
          <button type='button' className='button button-secondary' onClick={summarize} disabled={loading}>
            {loading ? 'Summarizing…' : status === 'error' ? 'Try again' : 'Summarize with AI'}
          </button>
        )}
      </div>

      {status === 'idle' && (
        <p className={styles.hint}>The role, stack, requirements, salary and red flags in a few lines.</p>
      )}

      {/* Always rendered, so screen readers announce the summary; `aria-busy` holds the
          announcement until it is complete */}
      <div className={styles.text} aria-live='polite' aria-busy={loading}>
        <SummaryText text={text} />
      </div>

      {error && <p role='alert' className={styles.error}>{error}</p>}
      {status === 'done' && (
        <p className={styles.hint}>Written by AI from the posting, so it can be wrong: check the details below.</p>
      )}
    </section>
  )
}
