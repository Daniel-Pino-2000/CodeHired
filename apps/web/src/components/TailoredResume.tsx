import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { GapQuestion, ResumeChanges, TailorSource } from '../services/agent.ts'
import { ApiError } from '../services/api.ts'
import { recordOutcomes, resumeOutcomes, type FeedbackTarget } from '../services/feedback.ts'
import { getResumeText, getReviewedResume } from '../services/resume.ts'
import { signOutOn401 } from '../store/authStore.ts'
import { buildDocument, saveFile, type DocumentFormat, type PlainDocument } from '../utils/documents.ts'
import { draftParagraphs, linesDraft, structuredDraft, type ResumeDraft } from '../utils/resumeDraft.ts'
import { contactLines, joinWrapped, matchesReviewed, matchesSources, resumeLines, sourceMap } from '../utils/tailorExport.ts'
import { ResumeEditor } from './ResumeEditor.tsx'
import styles from './TailorApplication.module.css'

// The resume part of a tailoring or a strengthening (#135): the full rewritten resume with every
// checked change in place, beside the original, to edit and download; the sources of each change;
// and what the checks removed. Shared by "Tailor my application" and "Strengthen my resume".

const MAX_ANSWER = 1000

interface GapQuestionsFormProps {
  questions: GapQuestion[]
  // By topic; a question with none shows its saved answer
  answers: Record<string, string>
  onChange: (answers: Record<string, string>) => void
  onSubmit: (event: FormEvent) => void
  busy: boolean
  // Shown when there is nothing to ask
  none: string
  submitLabel: string
}

// The gap questions: skills the resume doesn't show, each answered (or skipped) by the user
export function GapQuestionsForm ({ questions, answers, onChange, onSubmit, busy, none, submitLabel }: GapQuestionsFormProps) {
  return (
    <form className={styles.questions} onSubmit={onSubmit}>
      {questions.length === 0
        ? <p className={styles.hint}>{none}</p>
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
            onChange={(event) => onChange({ ...answers, [question.topic]: event.target.value })}
            disabled={busy}
          />
        </label>
      ))}
      <button type='submit' className='button button-primary' disabled={busy}>{submitLabel}</button>
    </form>
  )
}

// What a source is, by its id (services/agent.ts, TailorSource)
const SOURCE_LABELS: Record<string, string> = { b: 'Line', r: 'Role', e: 'Education', s: 'Section', h: 'Headline', k: 'Skills' }

function sourceLabel ({ id, kind }: TailorSource) {
  if (kind === 'answer') return 'Your answer'
  if (/^L\d+$/.test(id)) return `Line ${id.slice(1)}`
  return SOURCE_LABELS[id.charAt(0)] ?? 'Resume'
}

// Where a part of the letter or a suggestion came from: the user's own resume lines and answers
export function Sources ({ ids, sources }: { ids: string[], sources: Map<string, TailorSource> }) {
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

// "DOCX" and "PDF" buttons that build a file and download it. `make` gives the document, or
// throws an Error whose message is shown.
export function Downloads ({ label, fileName, make }: { label: string, fileName: string, make: () => Promise<PlainDocument> }) {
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
async function unlessGone<T> (read: Promise<T>, changed: string): Promise<T> {
  try {
    return await read
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new Error(changed, { cause: error })
    throw error
  }
}

// The full rewritten resume: the resume the result was written from (the structured one the user
// reviewed, or the file's stored text), checked against what the result cites, with every change
// in place
async function loadDraft (result: ResumeChanges, changed: string): Promise<ResumeDraft> {
  if (result.resume_reviewed_at !== null) {
    const [reviewed, file] = await Promise.all([unlessGone(getReviewedResume(), changed), unlessGone(getResumeText(), changed)])
    if (!matchesReviewed(reviewed, result)) throw new Error(changed)
    return structuredDraft(reviewed.resume, contactLines(file.text, reviewed.resume.name), result.suggestions)
  }
  const resume = await unlessGone(getResumeText(), changed)
  const lines = resumeLines(resume.text)
  if (!matchesSources(lines, result.sources)) throw new Error(changed)
  return linesDraft(joinWrapped(lines, result), result.suggestions)
}

type DraftState = { status: 'loading' } | { status: 'ready', draft: ResumeDraft } | { status: 'error', message: string }

// `ready`: a draft the page has already (the sample demo, #230): nothing is loaded
function useResumeDraft (result: ResumeChanges, changed: string, ready?: ResumeDraft) {
  const [state, setState] = useState<DraftState>(ready ? { status: 'ready', draft: ready } : { status: 'loading' })
  const given = ready !== undefined
  useEffect(() => {
    if (given) return
    let current = true
    loadDraft(result, changed)
      .then((draft) => { if (current) setState({ status: 'ready', draft }) })
      .catch((error: unknown) => {
        if (!current) return
        if (signOutOn401(error)) return
        setState({ status: 'error', message: error instanceof Error && error.message ? error.message : "Couldn't load your resume. Try again." })
      })
    return () => { current = false }
  }, [result, changed, given])
  const setDraft = (draft: ResumeDraft) => setState({ status: 'ready', draft })
  return [state, setDraft] as const
}

interface TailoredResumeProps {
  result: ResumeChanges
  title: string
  // The download's file name, without the extension
  fileName: string
  // Shown when the resume changed since the result was written: what to do again
  changed: string
  // What the changed side of the editor is called
  label?: string
  // The draft, when the page has it already; otherwise it's loaded from the user's resume
  draft?: ResumeDraft
  // Where a download records what the user did with each suggestion (#234); none in the sample demo
  feedback?: FeedbackTarget
}

// The full rewritten resume, to edit and download
export function TailoredResume ({ result, title, fileName, changed, label, draft: ready, feedback }: TailoredResumeProps) {
  const [draft, setDraft] = useResumeDraft(result, changed, ready)
  const sources = sourceMap(result)

  const resume = async (): Promise<PlainDocument> => {
    if (draft.status !== 'ready') throw new Error(changed)
    // The suggestions as the user takes them, anonymously; never waited for
    if (feedback) recordOutcomes(feedback, 'resume', resumeOutcomes(draft.draft))
    return { title: 'Resume', paragraphs: draftParagraphs(draft.draft) }
  }
  const renderSources = (ids: string[]) => <Sources ids={ids} sources={sources} />

  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      <p className={styles.hint}>
        {result.suggestions.length > 0
          ? 'Your resume with every checked change in place, next to the original. Undo any change, edit any line, or add your own, then download it. Lines you write or edit are yours: they are downloaded as you wrote them, but not checked.'
          : `${result.removed.some((r) => r.part === 'suggestion')
            ? 'No change to your resume passed the checks.'
            : 'The AI suggested no change to your resume this time.'} Your resume is below as it is: edit it or add lines of your own, then download it.`}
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
          <ResumeEditor draft={draft.draft} onChange={setDraft} renderSources={renderSources} label={label} />
          <Downloads label='Download this resume' fileName={fileName} make={resume} />
        </>
      )}
    </section>
  )
}

// What the checks took out, and why
export function RemovedByChecks ({ result }: { result: ResumeChanges }) {
  if (result.removed.length === 0) return null
  return (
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
  )
}
