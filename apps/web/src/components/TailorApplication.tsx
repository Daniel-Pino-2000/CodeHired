import { useId, useState, type FormEvent } from 'react'
import { Link, useLocation } from 'react-router'
import type { Tailoring, TailorSource } from '../services/agent.ts'
import { ApiError } from '../services/api.ts'
import { getResumeText, getReviewedResume } from '../services/resume.ts'
import { useTailoring } from '../hooks/useTailoring.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import { buildDocument, saveFile, type DocumentFormat, type PlainDocument } from '../utils/documents.ts'
import {
  contactLines,
  letterParagraphs,
  matchesReviewed,
  matchesSources,
  resumeLines,
  structuredResume,
  tailoredResume
} from '../utils/tailorExport.ts'
import styles from './TailorApplication.module.css'

const MAX_ANSWER = 1000

// What a source is, by its id (services/agent.ts, TailorSource)
const SOURCE_LABELS: Record<string, string> = { b: 'Line', r: 'Role', e: 'Education', s: 'Section', h: 'Headline', k: 'Skills' }

function sourceLabel ({ id, kind }: TailorSource) {
  if (kind === 'answer') return 'Your answer'
  if (/^L\d+$/.test(id)) return `Line ${id.slice(1)}`
  return SOURCE_LABELS[id.charAt(0)] ?? 'Resume'
}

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
            <span className={styles.sourceId}>{sourceLabel(line)}</span>
            {line.text}
          </li>
        ))}
      </ul>
    </details>
  )
}

const FORMATS: DocumentFormat[] = ['docx', 'pdf']
const RESUME_CHANGED = 'Your resume changed since this was written. Tailor your application again to download it.'

// "DOCX" and "PDF" buttons that build a file and download it. `make` gives the document, or
// throws an Error whose message is shown.
function Downloads ({ label, fileName, make }: { label: string, fileName: string, make: () => Promise<PlainDocument> }) {
  const [busy, setBusy] = useState<DocumentFormat | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function download (format: DocumentFormat) {
    setBusy(format)
    setError(null)
    try {
      saveFile(await buildDocument(format, await make()), `${fileName}.${format}`)
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Couldn't make the file. Try again.")
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className={styles.downloads}>
      <span className={styles.downloadLabel}>{label}</span>
      {FORMATS.map((format) => (
        <button
          key={format}
          type='button'
          className='button button-secondary'
          onClick={() => download(format)}
          disabled={busy !== null}
          aria-label={`${label} as ${format.toUpperCase()}`}
        >
          {busy === format ? 'Making…' : format.toUpperCase()}
        </button>
      ))}
      {error && <p role='alert' className={styles.error}>{error}</p>}
    </div>
  )
}

// A resume or its review that is gone (404) means it changed since the result was written
async function unlessGone<T> (read: Promise<T>): Promise<T> {
  try {
    return await read
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new Error(RESUME_CHANGED, { cause: error })
    throw error
  }
}

// The resume the result was written from, with the accepted suggestions in place of the lines they
// replace: the structured resume the user reviewed, or the file's stored text. Read when the user
// downloads it, and checked against what the result was written from.
async function resumeDocument (result: Tailoring, accepted: Set<string>): Promise<PlainDocument> {
  const suggestions = result.suggestions.filter((suggestion) => accepted.has(suggestion.id))
  if (result.resume_reviewed_at !== null) {
    const [reviewed, file] = await Promise.all([unlessGone(getReviewedResume()), unlessGone(getResumeText())])
    if (!matchesReviewed(reviewed, result)) throw new Error(RESUME_CHANGED)
    const contact = contactLines(file.text, reviewed.resume.name)
    return { title: 'Resume', paragraphs: structuredResume(reviewed.resume, contact, suggestions) }
  }
  const resume = await unlessGone(getResumeText())
  const lines = resumeLines(resume.text)
  if (!matchesSources(lines, result.sources)) throw new Error(RESUME_CHANGED)
  return { title: 'Resume', paragraphs: tailoredResume(lines, suggestions) }
}

function Result ({ result, onEdit }: { result: Tailoring, onEdit: () => void }) {
  const sources = new Map(result.sources.map((source) => [source.id, source]))
  const [copied, setCopied] = useState(false)
  const [accepted, setAccepted] = useState<Set<string>>(new Set())

  async function copy () {
    await navigator.clipboard.writeText(letterParagraphs(result).join('\n\n'))
    setCopied(true)
  }

  function toggle (id: string) {
    const next = new Set(accepted)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setAccepted(next)
  }

  const letter = async () => ({ title: 'Cover letter', paragraphs: letterParagraphs(result) })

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
        {result.cover_letter.length > 0 && <Downloads label='Download the letter' fileName='cover-letter' make={letter} />}
      </section>

      {result.suggestions.length > 0 && (
        <section className={styles.section}>
          <h3 className={styles.sectionTitle}>Suggested resume changes</h3>
          <p className={styles.hint}>Tick the changes you want, then download your resume with them in place.</p>
          {result.resume_reviewed_at === null && (
            <p className={styles.hint}>
              These follow your file's lines. <Link to='/profile/resume'>Review how CodeHired reads your resume</Link> and
              they'll name the role and bullet each one changes.
            </p>
          )}
          <ol className={styles.suggestions}>
            {result.suggestions.map((suggestion) => {
              const replaced = sources.get(suggestion.replaces)
              return (
                <li key={suggestion.id}>
                  <p className={styles.suggested}>{suggestion.text}</p>
                  {suggestion.why && <p className={styles.why}>{suggestion.why}</p>}
                  {replaced && <p className={styles.why}>Replaces: {replaced.text}</p>}
                  <Sources ids={suggestion.sources} sources={sources} />
                  <label className={styles.accept}>
                    <input type='checkbox' checked={accepted.has(suggestion.id)} onChange={() => toggle(suggestion.id)} />
                    Use this change
                  </label>
                </li>
              )
            })}
          </ol>
          <Downloads
            label={`Download my resume with ${accepted.size} ${accepted.size === 1 ? 'change' : 'changes'}`}
            fileName='resume-tailored'
            make={() => resumeDocument(result, accepted)}
          />
        </section>
      )}

      {result.removed.length > 0 && (
        <details className={styles.removed}>
          <summary>Removed by the checks ({result.removed.length})</summary>
          <p className={styles.hint}>These parts said something your resume and answers don't, or changed no line of your resume, so they were taken out. Each says why.</p>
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
        removed anything they couldn't trace. Nothing is saved or sent: copy or download what you want to keep, and read it
        before you use it. <button type='button' className={styles.link} onClick={onEdit}>Change my answers</button>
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
