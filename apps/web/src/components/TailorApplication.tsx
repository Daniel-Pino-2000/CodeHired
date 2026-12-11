import { useId, useState, type FormEvent } from 'react'
import { Link, useLocation } from 'react-router'
import type { Tailoring, TailorSource } from '../services/agent.ts'
import { useTailoring } from '../hooks/useTailoring.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import styles from './TailorApplication.module.css'

const MAX_ANSWER = 1000

// Where a part of the letter or a suggestion came from: the user's own resume lines and answers
function Sources ({ ids, sources }: { ids: string[], sources: Map<string, TailorSource> }) {
  const lines = ids.map((id) => sources.get(id)).filter((source) => source !== undefined)
  if (lines.length === 0) return null
  return (
    <details className={styles.sources}>
      <summary>From your {lines.some((l) => l.kind === 'answer') ? 'resume and answers' : 'resume'}</summary>
      <ul>
        {lines.map((line) => (
          <li key={line.id}>
            <span className={styles.sourceId}>{line.kind === 'answer' ? 'Your answer' : `Line ${line.id.slice(1)}`}</span>
            {line.text}
          </li>
        ))}
      </ul>
    </details>
  )
}

function letterText (result: Tailoring) {
  return [result.greeting, ...result.cover_letter.map((p) => p.text), result.closing].join('\n\n')
}

function Result ({ result, onEdit }: { result: Tailoring, onEdit: () => void }) {
  const sources = new Map(result.sources.map((source) => [source.id, source]))
  const [copied, setCopied] = useState(false)

  async function copy () {
    await navigator.clipboard.writeText(letterText(result))
    setCopied(true)
  }

  return (
    <div className={styles.result}>
      <section className={styles.section}>
        <div className={styles.sectionHeading}>
          <h3 className={styles.sectionTitle}>Cover letter</h3>
          {result.cover_letter.length > 0 && (
            <button type='button' className='button button-secondary' onClick={copy}>
              {copied ? 'Copied' : 'Copy letter'}
            </button>
          )}
        </div>
        {result.cover_letter.length === 0
          ? <p className={styles.hint}>Nothing in the letter passed the checks. Answer more questions or try again.</p>
          : (
            <div className={styles.letter}>
              <p>{result.greeting}</p>
              {result.cover_letter.map((paragraph, index) => (
                <div key={index} className={styles.paragraph}>
                  <p>{paragraph.text}</p>
                  <Sources ids={paragraph.sources} sources={sources} />
                </div>
              ))}
              <p>{result.closing}</p>
            </div>
            )}
      </section>

      {result.suggestions.length > 0 && (
        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>Suggested resume changes</h3>
          <ol className={styles.suggestions}>
            {result.suggestions.map((suggestion) => (
              <li key={suggestion.id}>
                <p className={styles.suggested}>{suggestion.text}</p>
                {suggestion.why && <p className={styles.why}>{suggestion.why}</p>}
                <Sources ids={suggestion.sources} sources={sources} />
              </li>
            ))}
          </ol>
        </section>
      )}

      {result.removed.length > 0 && (
        <details className={styles.removed}>
          <summary>Removed by the checks ({result.removed.length})</summary>
          <p className={styles.hint}>These parts said something your resume and answers don't, so they were taken out.</p>
          <ul>
            {result.removed.map((removed, index) => (
              <li key={index}>
                <p className={styles.removedText}>{removed.text}</p>
                <p className={styles.why}>{removed.reason}</p>
              </li>
            ))}
          </ul>
        </details>
      )}

      <p className={styles.hint}>
        Written by AI from your resume and your answers only; every part shows the lines it came from, and two checks
        removed anything they couldn't trace. Nothing is saved or sent: copy what you want to keep, and read it before
        you use it. <button type='button' className={styles.link} onClick={onEdit}>Change my answers</button>
      </p>
    </div>
  )
}

// "Tailor my application" on a job page (#135): gap questions first, then a cover letter and
// suggested resume changes written only from the user's resume and answers.
export function TailorApplication ({ jobId }: { jobId: string }) {
  const user = useAuthStore((state) => state.user)
  const authStatus = useAuthStore((state) => state.status)
  const location = useLocation()
  const { step, questions, result, error, start, write, edit } = useTailoring(jobId)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const titleId = useId()

  if (authStatus === 'loading') return null

  async function begin () {
    setAnswers({})
    await start()
  }

  async function submit (event: FormEvent) {
    event.preventDefault()
    const given = Object.fromEntries(questions.map((q) => [q.topic, answers[q.topic] ?? q.answer ?? '']))
    await write(given)
  }

  const busy = step === 'asking' || step === 'writing'

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <div className={styles.heading}>
        <h2 id={titleId} className={styles.title}>Tailor my application</h2>
        {user && (step === 'idle' || step === 'asking') && (
          <button type='button' className='button button-secondary' onClick={begin} disabled={busy}>
            {step === 'asking' ? 'Reading the posting…' : error ? 'Try again' : 'Tailor my application'}
          </button>
        )}
      </div>

      {!user && (
        <p className={styles.hint}>
          <Link to={loginPath(location)}>Sign in</Link> to get a cover letter and suggested resume changes for this job,
          written only from your own resume.
        </p>
      )}
      {user && step === 'idle' && !error && (
        <p className={styles.hint}>
          A few questions about skills the posting asks for and your resume doesn't show, then a cover letter and
          suggested changes to your resume lines. Only what your resume and answers say: nothing is invented, sent or
          saved. Uses your <Link to='/profile'>uploaded resume</Link>; takes about a minute.
        </p>
      )}

      <div aria-live='polite' aria-busy={busy}>
        {(step === 'questions' || step === 'writing') && (
          <form className={styles.questions} onSubmit={submit}>
            {questions.length === 0
              ? <p className={styles.hint}>Your resume already names every skill the posting lists. Nothing to ask.</p>
              : (
                <p className={styles.hint}>
                  Answer only what's true; leave a question empty to skip it. Answers are saved to your profile and used
                  as facts from you.
                </p>
                )}
            {questions.map((question) => (
              <label key={question.topic} className={styles.question}>
                <span>
                  {question.question}
                  {!question.required && <span className={styles.optional}>Nice to have</span>}
                </span>
                {question.quote && <blockquote className={styles.quote}>“{question.quote}”</blockquote>}
                <textarea
                  rows={2}
                  maxLength={MAX_ANSWER}
                  value={answers[question.topic] ?? question.answer ?? ''}
                  onChange={(event) => setAnswers({ ...answers, [question.topic]: event.target.value })}
                  disabled={busy}
                />
              </label>
            ))}
            <button type='submit' className='button button-primary' disabled={busy}>
              {step === 'writing' ? 'Writing and checking…' : 'Write my cover letter'}
            </button>
          </form>
        )}

        {step === 'done' && result && <Result result={result} onEdit={edit} />}
      </div>

      {error && <p role='alert' className={styles.error}>{error}</p>}
    </section>
  )
}
