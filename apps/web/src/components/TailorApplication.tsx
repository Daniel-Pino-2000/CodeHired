import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import type { Tailoring, TailorSource } from '../services/agent.ts'
import { ApiError } from '../services/api.ts'
import { getResumeText, getReviewedResume } from '../services/resume.ts'
import type { TailorState } from '../hooks/useFromState.ts'
import { useTailoring } from '../hooks/useTailoring.ts'
import { signOutOn401, useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import { buildDocument, saveFile, type DocumentFormat, type PlainDocument } from '../utils/documents.ts'
import { draftParagraphs, linesDraft, structuredDraft, type ResumeDraft } from '../utils/resumeDraft.ts'
import { contactLines, letterParagraphs, matchesReviewed, matchesSources, resumeLines } from '../utils/tailorExport.ts'
import { ResumeEditor } from './ResumeEditor.tsx'
import styles from './TailorApplication.module.css'

const MAX_ANSWER = 1000
const MAX_PARAGRAPH = 3000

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

// The full rewritten resume: the resume the result was written from (the structured one the user
// reviewed, or the file's stored text), checked against what the result cites, with every change
// in place
async function loadDraft (result: Tailoring): Promise<ResumeDraft> {
  if (result.resume_reviewed_at !== null) {
    const [reviewed, file] = await Promise.all([unlessGone(getReviewedResume()), unlessGone(getResumeText())])
    if (!matchesReviewed(reviewed, result)) throw new Error(RESUME_CHANGED)
    return structuredDraft(reviewed.resume, contactLines(file.text, reviewed.resume.name), result.suggestions)
  }
  const resume = await unlessGone(getResumeText())
  const lines = resumeLines(resume.text)
  if (!matchesSources(lines, result.sources)) throw new Error(RESUME_CHANGED)
  return linesDraft(lines, result.suggestions)
}

type DraftState = { status: 'loading' } | { status: 'ready', draft: ResumeDraft } | { status: 'error', message: string }

function useResumeDraft (result: Tailoring) {
  const [state, setState] = useState<DraftState>({ status: 'loading' })
  useEffect(() => {
    let current = true
    loadDraft(result)
      .then((draft) => { if (current) setState({ status: 'ready', draft }) })
      .catch((error: unknown) => {
        if (!current) return
        if (signOutOn401(error)) return
        setState({ status: 'error', message: error instanceof Error && error.message ? error.message : "Couldn't load your resume. Try again." })
      })
    return () => { current = false }
  }, [result])
  const setDraft = (draft: ResumeDraft) => setState({ status: 'ready', draft })
  return [state, setDraft] as const
}

// A paragraph of the letter as the user has it: the agent's (checked) or their own edit
interface LetterPart {
  text: string
  original: string
  sources: string[]
}

function Result ({ result, onEdit }: { result: Tailoring, onEdit: () => void }) {
  const sources = new Map(result.sources.map((source) => [source.id, source]))
  const [copied, setCopied] = useState(false)
  const [paragraphs, setParagraphs] = useState<LetterPart[]>(() =>
    result.cover_letter.map((p) => ({ text: p.text, original: p.text, sources: p.sources })))
  const [editingLetter, setEditingLetter] = useState(false)
  const [draft, setDraft] = useResumeDraft(result)

  const letterText = () => letterParagraphs({ ...result, cover_letter: paragraphs })
  const editedParagraphs = paragraphs.filter((p) => p.text.trim() !== p.original.trim()).length

  async function copy () {
    await navigator.clipboard.writeText(letterText().join('\n\n'))
    setCopied(true)
  }

  function editParagraph (index: number, text: string) {
    setParagraphs(paragraphs.map((p, i) => (i === index ? { ...p, text } : p)))
    setCopied(false)
  }

  const letter = async () => ({ title: 'Cover letter', paragraphs: letterText() })
  const resume = async (): Promise<PlainDocument> => {
    if (draft.status !== 'ready') throw new Error(RESUME_CHANGED)
    return { title: 'Resume', paragraphs: draftParagraphs(draft.draft) }
  }
  const renderSources = (ids: string[]) => <Sources ids={ids} sources={sources} />

  return (
    <div className={styles.result}>
      <section className={styles.section}>
        <div className={styles.sectionHeading}>
          <h3 className={styles.sectionTitle}>Cover letter</h3>
          {result.cover_letter.length > 0 && (
            <div className={styles.letterActions}>
              <button type='button' className='button button-secondary' onClick={() => setEditingLetter(!editingLetter)}>
                {editingLetter ? 'Done editing' : 'Edit the letter'}
              </button>
              <button type='button' className='button button-secondary' onClick={copy}>
                {copied ? 'Copied' : 'Copy letter'}
              </button>
            </div>
          )}
        </div>
        {result.cover_letter.length === 0
          ? <p className={styles.hint}>Nothing in the letter passed the checks. Answer more questions or try again.</p>
          : (
            <div className={styles.letter}>
              <p>{result.greeting}</p>
              {paragraphs.map((paragraph, index) => {
                const edited = paragraph.text.trim() !== paragraph.original.trim()
                return (
                  <div key={index} className={styles.paragraph}>
                    {editingLetter
                      ? (
                        <label className={styles.letterEdit}>
                          <span className='visually-hidden'>Paragraph {index + 1}</span>
                          <textarea
                            rows={5}
                            maxLength={MAX_PARAGRAPH}
                            value={paragraph.text}
                            onChange={(event) => editParagraph(index, event.target.value)}
                          />
                        </label>
                        )
                      : <p>{paragraph.text}</p>}
                    {edited
                      ? <p className={styles.why}>Your edit, not checked. <button type='button' className={styles.link} onClick={() => editParagraph(index, paragraph.original)}>Undo my edit</button></p>
                      : <Sources ids={paragraph.sources} sources={sources} />}
                  </div>
                )
              })}
              <p>{result.closing}</p>
            </div>
            )}
        {result.cover_letter.length > 0 && (
          <Downloads
            label={editedParagraphs > 0 ? 'Download the letter with your edits' : 'Download the letter'}
            fileName='cover-letter'
            make={letter}
          />
        )}
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>Your tailored resume</h3>
        <p className={styles.hint}>
          {result.suggestions.length > 0
            ? 'Your resume with every checked change in place, next to the original. Undo any change, edit any line, or add your own, then download it. Lines you write or edit are yours: they are downloaded as you wrote them, but not checked.'
            : 'No change to your resume passed the checks. Your resume is below as it is: edit it or add lines of your own, then download it.'}
        </p>
        {result.resume_reviewed_at === null && (
          <p className={styles.hint}>
            This follows your file's lines. <Link to='/profile/resume'>Review how CodeHired reads your resume</Link> and
            the changes will name the role and bullet each one changes, and can update your skills list.
          </p>
        )}
        {draft.status === 'loading' && <p className={styles.hint}>Loading your resume…</p>}
        {draft.status === 'error' && <p role='alert' className={styles.error}>{draft.message}</p>}
        {draft.status === 'ready' && (
          <>
            <ResumeEditor draft={draft.draft} onChange={setDraft} renderSources={renderSources} />
            <Downloads label='Download this resume' fileName='resume-tailored' make={resume} />
          </>
        )}
      </section>

      {result.removed.length > 0 && (
        <details className={styles.removed}>
          <summary>Removed by the checks ({result.removed.length})</summary>
          <p className={styles.hint}>These parts said something your resume and answers don't, or had no place in your resume, so they were taken out. Each says why.</p>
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
        removed anything they couldn't trace. Your own edits aren't checked. Nothing is saved or sent: copy or download
        what you want to keep, and read it before you use it. <button type='button' className={styles.link} onClick={onEdit}>Change my answers</button>
      </p>
    </div>
  )
}

// "Tailor my application" on a job page (#135): gap questions first, then a cover letter and
// the full tailored resume, written only from the user's resume and answers. Opened from a tracked
// application (TailorState), it starts at once and brings the panel into view.
export function TailorApplication ({ jobId }: { jobId: string }) {
  const user = useAuthStore((state) => state.user)
  const authStatus = useAuthStore((state) => state.status)
  const location = useLocation()
  const navigate = useNavigate()
  const { step, questions, result, error, start, write, edit } = useTailoring(jobId)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const titleId = useId()
  const panel = useRef<HTMLElement>(null)
  const title = useRef<HTMLHeadingElement>(null)

  const requested = user !== null && step === 'idle' && (location.state as TailorState | null)?.tailor === true
  useEffect(() => {
    if (!requested) return
    // On a timer, so React's second run of effects in development starts it only once
    const timer = setTimeout(() => {
      // Once: the history entry forgets the request, so a reload or Back doesn't start it again
      const { tailor: _, ...rest } = location.state as TailorState
      void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: rest })
      panel.current?.scrollIntoView({ block: 'start' })
      title.current?.focus({ preventScroll: true })
      void start()
    }, 0)
    return () => clearTimeout(timer)
  }, [requested, location, navigate, start])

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
    <section ref={panel} className={styles.panel} aria-labelledby={titleId}>
      <div className={styles.heading}>
        <h2 id={titleId} ref={title} tabIndex={-1} className={styles.title}>Tailor my application</h2>
        {user && (step === 'idle' || step === 'asking') && (
          <button type='button' className='button button-secondary' onClick={begin} disabled={busy}>
            {step === 'asking' ? 'Reading the posting…' : error ? 'Try again' : 'Tailor my application'}
          </button>
        )}
      </div>

      {!user && (
        <p className={styles.hint}>
          <Link to={loginPath(location)}>Sign in</Link> to get a cover letter and a tailored resume for this job,
          written only from your own resume.
        </p>
      )}
      {user && step === 'idle' && !error && (
        <p className={styles.hint}>
          A few questions about skills the posting asks for and your resume doesn't show, then a cover letter and
          your resume tailored to the posting, to edit. Only what your resume and answers say: nothing is invented, sent or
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
