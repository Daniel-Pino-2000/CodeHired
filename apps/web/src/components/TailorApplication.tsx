import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import type { Tailoring } from '../services/agent.ts'
import type { TailorState } from '../hooks/useFromState.ts'
import { feedbackTarget, letterOutcomes, recordOutcomes, recordRegenerated, type FeedbackTarget } from '../services/feedback.ts'
import { useResumeDraft } from '../hooks/useResumeDraft.ts'
import { useTailoring } from '../hooks/useTailoring.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import { draftName, type ResumeDraft } from '../utils/resumeDraft.ts'
import { letterParagraphs, signedClosing, sourceMap } from '../utils/tailorExport.ts'
import { RateResult } from './RateResult.tsx'
import { Downloads, GapQuestionsForm, RemovedByChecks, Sources, TailoredResume } from './TailoredResume.tsx'
import styles from './TailorApplication.module.css'

const MAX_PARAGRAPH = 3000
const RESUME_CHANGED = 'Your resume changed since this was written. Tailor your application again to download it.'

// A paragraph of the letter as the user has it: the agent's (checked) or their own edit
interface LetterPart {
  text: string
  original: string
  sources: string[]
  posting?: string[]
}

interface TailoringResultProps {
  result: Tailoring
  // Back to the questions; without it (the sample demo, #230) there's no link
  onEdit?: () => void
  // The tailored resume, when the page has it already (the sample demo); otherwise it's loaded
  draft?: ResumeDraft
  // Where what the user does with the result is recorded, anonymously (#234); none in the demo
  feedback?: FeedbackTarget
}

// The cover letter, the tailored resume and what the checks removed
export function TailoringResult ({ result, onEdit, draft: ready, feedback }: TailoringResultProps) {
  const [draft, setDraft] = useResumeDraft(result, RESUME_CHANGED, ready)
  const sources = sourceMap(result)
  const [copied, setCopied] = useState(false)
  const [paragraphs, setParagraphs] = useState<LetterPart[]>(() =>
    result.cover_letter.map((p) => ({ text: p.text, original: p.text, sources: p.sources, posting: p.posting })))
  const [editingLetter, setEditingLetter] = useState(false)

  // The model never gets the name: the letter is signed here, with the tailored resume's (#346).
  // It isn't copied or downloaded before the resume is in, or it would go out unsigned.
  const closing = signedClosing(result.closing, draft.status === 'ready' ? draftName(draft.draft) : '')
  const loading = draft.status === 'loading'
  const letterText = () => letterParagraphs({ ...result, cover_letter: paragraphs, closing })
  const editedParagraphs = paragraphs.filter((p) => p.text.trim() !== p.original.trim()).length

  // The letter's paragraphs as the user takes them, anonymously; never waited for
  const recordLetter = () => { if (feedback) recordOutcomes(feedback, 'letter', letterOutcomes(paragraphs)) }

  async function copy () {
    await navigator.clipboard.writeText(letterText().join('\n\n'))
    setCopied(true)
    recordLetter()
  }

  function editParagraph (index: number, text: string) {
    setParagraphs(paragraphs.map((p, i) => (i === index ? { ...p, text } : p)))
    setCopied(false)
  }

  const letter = async () => {
    recordLetter()
    return { title: 'Cover letter', paragraphs: letterText() }
  }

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
              <button type='button' className='button button-secondary' onClick={copy} disabled={loading}>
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
                      : <Sources ids={paragraph.sources} sources={sources} posting={paragraph.posting} />}
                  </div>
                )
              })}
              <p className={styles.closing}>{closing}</p>
            </div>
            )}
        {result.cover_letter.length > 0 && (
          <Downloads
            label={editedParagraphs > 0 ? 'Download the letter with your edits' : 'Download the letter'}
            fileName='cover-letter'
            make={letter}
            waiting={loading}
          />
        )}
      </section>

      <TailoredResume result={result} title='Your tailored resume' fileName='resume-tailored' changed={RESUME_CHANGED} draft={draft} onDraftChange={setDraft} feedback={feedback} />

      <RemovedByChecks result={result} />

      {feedback && <RateResult target={feedback} />}

      <p className={styles.hint}>
        Written by AI from your resume and your answers only; every part shows the lines it came from, and two checks
        removed anything they couldn't trace. Your own edits aren't checked. What you write isn't saved or sent: copy or
        download what you want to keep, and read it before you use it.{feedback && <>{' '}When you download or copy, CodeHired counts which suggestions you kept, edited or turned down, without your name or any text.</>}
        {onEdit && <>{' '}<button type='button' className={styles.link} onClick={onEdit}>Change my answers</button></>}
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
  const { step, asked, questions, result, error, start, write, edit } = useTailoring(jobId)
  // A new key for each result, so its feedback is its own
  const feedback = useMemo(() => (result ? feedbackTarget('tailor', result) : undefined), [result])
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const titleId = useId()
  const panel = useRef<HTMLElement>(null)
  const title = useRef<HTMLHeadingElement>(null)

  // The history entry that asked to start, once acted on. The router shows the cleared entry in a
  // transition, a moment later (#210); until then this keeps a failed start from starting again.
  const handled = useRef<string | null>(null)
  const requested = user !== null && step === 'idle' && (location.state as TailorState | null)?.tailor === true
  useEffect(() => {
    if (!requested || handled.current === location.key) return
    // On a timer, so React's second run of effects in development starts it only once
    const timer = setTimeout(() => {
      handled.current = location.key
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
          written only from your own resume. <Link to='/demo'>See a sample</Link>.
        </p>
      )}
      {user && step === 'idle' && !error && (
        <p className={styles.hint}>
          A few questions about skills the posting asks for and your resume doesn't show, then a cover letter and
          your resume tailored to the posting, to edit. Only what your resume and answers say: nothing is invented, sent or
          saved. Uses your <Link to='/profile'>uploaded resume</Link>; takes a minute or two.
        </p>
      )}

      <div aria-live='polite' aria-busy={busy}>
        {(step === 'questions' || step === 'writing') && (
          <GapQuestionsForm
            questions={questions}
            answers={answers}
            onChange={setAnswers}
            onSubmit={submit}
            busy={busy}
            none={asked?.nothing_to_compare
              ? 'The short preview names no skills to ask about. For a letter that fits the job, paste the full posting above first.'
              : 'Your resume already names every skill the posting lists. Nothing to ask.'}
            submitLabel={step === 'writing' ? 'Writing and checking…' : 'Write my cover letter'}
          />
        )}

        {step === 'done' && result && (
          <TailoringResult
            result={result}
            // Changing the answers asks for a new letter: this one was regenerated
            onEdit={() => { if (feedback) recordRegenerated(feedback); edit() }}
            feedback={feedback}
          />
        )}
      </div>

      {error && <p role='alert' className={styles.error}>{error}</p>}
    </section>
  )
}
