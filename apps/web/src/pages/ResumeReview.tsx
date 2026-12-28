import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Link } from 'react-router'
import type { ResumeItem, StructuredResume } from '@codehired/shared/api'
import { AiPausedNotice } from '../components/AiPausedNotice.tsx'
import { Field } from '../components/Field.tsx'
import fieldStyles from '../components/Field.module.css'
import { AGENT_URL } from '../config.ts'
import { readResume, type ResumeParse } from '../services/agent.ts'
import { ApiError, errorStatus } from '../services/api.ts'
import { getResumeStatus, getReviewedResume, saveReviewedResume } from '../services/resume.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { formatDate } from '../utils/format.ts'
import { cleanResume, highestId, moveSectionUp, resumeOrder, splitSkills, STRUCTURE_LIMITS, structureErrors } from '../utils/resumeStructure.ts'
import { stillUnplaced } from '../utils/unplacedLines.ts'
import profileStyles from './Profile.module.css'
import styles from './ResumeReview.module.css'

// `read` is the resume as it was read: a line placed nowhere leaves the list when the draft gets it
type Notes = Pick<ResumeParse, 'unplaced' | 'dropped' | 'truncated'> & { read: StructuredResume }

type Load =
  | { state: 'loading' }
  | { state: 'error' }
  // No file, or one with no text to read
  | { state: 'none', reason: 'no-file' | 'no-text' }
  | { state: 'unread', uploadedAt: string }
  | { state: 'editing', uploadedAt: string, draft: StructuredResume, reviewedAt: string | null, notes: Notes | null }

const OFFLINE = "Couldn't reach CodeHired. Check your connection and try again."
const messageOf = (error: unknown) => (error instanceof ApiError ? error.message : OFFLINE)

// Review how CodeHired reads your resume (#135): the agent reads the uploaded file into roles,
// bullets, education, skills and other sections, every word copied from the file; the user
// corrects it once and saves it. The tailored resume and its diff view will build on what they save.
export default function ResumeReviewPage () {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [busy, setBusy] = useState<'reading' | 'saving' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const reading = useRef<AbortController | null>(null)

  useEffect(() => () => reading.current?.abort(), [])

  useEffect(() => {
    const controller = new AbortController()
    const start = async () => {
      const { file } = await getResumeStatus(controller.signal)
      if (!file) return setLoad({ state: 'none', reason: 'no-file' })
      if (!file.hasText) return setLoad({ state: 'none', reason: 'no-text' })
      if (!file.reviewedAt) return setLoad({ state: 'unread', uploadedAt: file.uploadedAt })
      const reviewed = await getReviewedResume(controller.signal)
      setLoad({ state: 'editing', uploadedAt: reviewed.uploadedAt, draft: reviewed.resume, reviewedAt: reviewed.reviewedAt, notes: null })
    }
    start().catch(() => { if (!controller.signal.aborted) setLoad({ state: 'error' }) })
    return () => controller.abort()
  }, [attempt])

  const read = async () => {
    reading.current?.abort()
    const controller = new AbortController()
    reading.current = controller
    setBusy('reading')
    setError(null)
    setSaved(false)
    try {
      const result = await readResume({ signal: controller.signal })
      const notes = { unplaced: result.unplaced, dropped: result.dropped, truncated: result.truncated, read: result.resume }
      setLoad({ state: 'editing', uploadedAt: result.uploaded_at, draft: result.resume, reviewedAt: null, notes })
    } catch (caught) {
      if (!controller.signal.aborted) setError(messageOf(caught))
    } finally {
      if (!controller.signal.aborted) setBusy(null)
    }
  }

  const save = async (resume: StructuredResume) => {
    if (load.state !== 'editing') return
    setBusy('saving')
    setError(null)
    try {
      const result = await saveReviewedResume(load.uploadedAt, resume)
      setLoad({ ...load, draft: result.resume, reviewedAt: result.reviewedAt })
      setSaved(true)
    } catch (caught) {
      setError(errorStatus(caught) === 409 || errorStatus(caught) === 400 ? (caught as Error).message : "Couldn't save it. Try again.")
    } finally {
      setBusy(null)
    }
  }

  const canRead = AGENT_URL !== null
  // Reading the file calls the model: not while the AI features are paused (#220). A resume
  // reviewed before stays editable
  const aiPaused = useAiPaused()

  return (
    <section className={`container ${profileStyles.page}`}>
      <title>Review your resume · CodeHired</title>
      <header className={profileStyles.header}>
        <p className={styles.back}><Link to='/profile'>← Your profile</Link></p>
        <h1>Review your resume</h1>
        <p className={profileStyles.subtitle}>
          CodeHired reads your resume into roles, bullets, education and skills. Check it once and fix what it got
          wrong: the tailored resume for each job will build on what you save here.
        </p>
      </header>

      {load.state === 'loading' && <div className={profileStyles.loading} aria-busy='true' aria-label='Loading your resume' />}
      {load.state === 'error' && (
        <div role='alert' className={profileStyles.loadError}>
          <p>Couldn't load your resume.</p>
          <button type='button' className='button button-primary' onClick={() => { setLoad({ state: 'loading' }); setAttempt((n) => n + 1) }}>Try again</button>
        </div>
      )}
      {load.state === 'none' && (
        <div className={styles.panel}>
          <p>
            {load.reason === 'no-file'
              ? 'Upload your resume on your profile first.'
              : 'No text could be read from your resume file (is it a scan?). Upload a PDF or Word file with text on your profile.'}
          </p>
          <Link to='/profile' className='button button-primary'>Go to your profile</Link>
        </div>
      )}
      {load.state === 'unread' && (
        <div className={styles.panel}>
          <p>
            The agent reads your file once and sorts its lines. It copies your words and never adds any: a field it
            can't find in your file is left out, and lines it couldn't place are listed for you.
          </p>
          {canRead && aiPaused && <AiPausedNotice compact />}
          {canRead && !aiPaused
            ? (
              <button type='button' className='button button-primary' onClick={read} disabled={busy !== null} aria-busy={busy === 'reading'}>
                {busy === 'reading' ? 'Reading your resume…' : 'Read my resume'}
              </button>
              )
            : !canRead && <p className={styles.muted}>Reading resumes isn't available on this server.</p>}
          {busy === 'reading' && <p className={styles.muted} role='status'>This takes up to a minute.</p>}
          {error && <p role='alert' className={fieldStyles.error}>{error}</p>}
        </div>
      )}
      {load.state === 'editing' && (
        <ResumeEditor
          key={`${load.uploadedAt}-${load.reviewedAt ?? 'new'}`}
          initial={load.draft}
          notes={load.notes}
          reviewedAt={load.reviewedAt}
          busy={busy}
          error={error}
          saved={saved}
          onChange={() => setSaved(false)}
          onSave={save}
          onReadAgain={canRead && !aiPaused ? read : null}
        />
      )}
    </section>
  )
}

interface EditorProps {
  initial: StructuredResume
  notes: Notes | null
  reviewedAt: string | null
  busy: 'reading' | 'saving' | null
  error: string | null
  saved: boolean
  onChange: () => void
  onSave: (resume: StructuredResume) => void
  onReadAgain: (() => void) | null
}

function ResumeEditor ({ initial, notes, reviewedAt, busy, error, saved, onChange, onSave, onReadAgain }: EditorProps) {
  const [draft, setDraft] = useState(initial)
  const [skills, setSkills] = useState(initial.skills.join(', '))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const counter = useRef(highestId(initial))
  const newId = (prefix: string) => `${prefix}${++counter.current}`

  const update = (change: Partial<StructuredResume>) => {
    setDraft((current) => ({ ...current, ...change }))
    onChange()
  }
  const newItem = (): ResumeItem => ({ id: newId('b'), text: '' })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const resume = cleanResume({ ...draft, skills: splitSkills(skills) })
    const found = structureErrors(resume)
    setErrors(found)
    if (Object.keys(found).length > 0) return
    onSave(resume)
  }

  const { experience, education, sections } = draft
  const shownParts = partNames(cleanResume({ ...draft, skills: splitSkills(skills) }))

  return (
    <form className={profileStyles.form} onSubmit={submit} noValidate>
      {notes && <ReadingNotes notes={{ ...notes, unplaced: stillUnplaced(notes.unplaced, notes.read, { ...draft, skills: splitSkills(skills) }) }} />}

      <fieldset className={profileStyles.section}>
        <legend>You</legend>
        <div className={profileStyles.grid}>
          <Field label='Name' value={draft.name} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => update({ name: e.target.value })} />
          <Field label='Headline' value={draft.headline} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => update({ headline: e.target.value })} />
        </div>
        <ItemsEditor label='Summary' itemLabel='Summary line' items={draft.summary} onChange={(summary) => update({ summary })} newItem={newItem} />
      </fieldset>

      <fieldset className={profileStyles.section}>
        <legend>Experience</legend>
        {experience.length === 0 && <p className={styles.muted}>No roles yet.</p>}
        {experience.map((role, index) => {
          const set = (change: Partial<typeof role>) => update({ experience: experience.map((r) => (r.id === role.id ? { ...r, ...change } : r)) })
          return (
            <Entry
              key={role.id}
              title={`Role ${index + 1}${role.title ? `: ${role.title}` : ''}`}
              error={errors[role.id]}
              onRemove={() => update({ experience: experience.filter((r) => r.id !== role.id) })}
              onMoveUp={index > 0 ? () => update({ experience: moveUp(experience, index) }) : null}
            >
              <div className={profileStyles.grid}>
                <Field label='Title' value={role.title} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ title: e.target.value })} />
                <Field label='Company' value={role.company} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ company: e.target.value })} />
                <Field label='Location' value={role.location} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ location: e.target.value })} />
                <Field label='Start' placeholder='Jan 2020' value={role.start} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ start: e.target.value })} />
                <Field label='End' placeholder='Present' value={role.end} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ end: e.target.value })} />
              </div>
              <ItemsEditor label='Bullets' itemLabel={`Role ${index + 1} bullet`} items={role.bullets} onChange={(bullets) => set({ bullets })} newItem={newItem} />
            </Entry>
          )
        })}
        {experience.length < STRUCTURE_LIMITS.roles && (
          <div>
            <button
              type='button'
              className='button button-secondary'
              onClick={() => update({ experience: [...experience, { id: newId('r'), title: '', company: '', location: '', start: '', end: '', bullets: [] }] })}
            >
              Add a role
            </button>
          </div>
        )}
      </fieldset>

      <fieldset className={profileStyles.section}>
        <legend>Education</legend>
        {education.length === 0 && <p className={styles.muted}>No education yet.</p>}
        {education.map((entry, index) => {
          const set = (change: Partial<typeof entry>) => update({ education: education.map((e) => (e.id === entry.id ? { ...e, ...change } : e)) })
          return (
            <Entry
              key={entry.id}
              title={`Education ${index + 1}${entry.school ? `: ${entry.school}` : ''}`}
              error={errors[entry.id]}
              onRemove={() => update({ education: education.filter((e) => e.id !== entry.id) })}
              onMoveUp={index > 0 ? () => update({ education: moveUp(education, index) }) : null}
            >
              <div className={profileStyles.grid}>
                <Field label='School' value={entry.school} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ school: e.target.value })} />
                <Field label='Degree' value={entry.degree} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ degree: e.target.value })} />
                <Field label='Start' value={entry.start} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ start: e.target.value })} />
                <Field label='End' value={entry.end} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ end: e.target.value })} />
              </div>
              <ItemsEditor label='Details' itemLabel={`Education ${index + 1} detail`} items={entry.details} onChange={(details) => set({ details })} newItem={newItem} />
            </Entry>
          )
        })}
        {education.length < STRUCTURE_LIMITS.education && (
          <div>
            <button
              type='button'
              className='button button-secondary'
              onClick={() => update({ education: [...education, { id: newId('e'), school: '', degree: '', start: '', end: '', details: [] }] })}
            >
              Add education
            </button>
          </div>
        )}
      </fieldset>

      <fieldset className={profileStyles.section}>
        <legend>Skills</legend>
        <SkillsField value={skills} error={errors.skills} onChange={(value) => { setSkills(value); onChange() }} />
      </fieldset>

      <fieldset className={profileStyles.section}>
        <legend>Other sections</legend>
        <p className={styles.muted}>Projects, certifications, awards, languages… A section with no lines is left out. A title, such as a project's name, has its bullets under it.</p>
        {shownParts.length > 1 && <p className={styles.muted}>Order in your tailored resume: {shownParts.join(', ')}.</p>}
        {sections.map((section, index) => {
          const set = (change: Partial<typeof section>) => update({ sections: sections.map((s) => (s.id === section.id ? { ...s, ...change } : s)) })
          return (
            <Entry
              key={section.id}
              title={section.heading || `Section ${index + 1}`}
              error={errors[section.id]}
              onRemove={() => update({ sections: sections.filter((s) => s.id !== section.id) })}
              onMoveUp={index > 0 ? () => update(moveSectionUp(draft, index)) : null}
            >
              <Field label='Heading' value={section.heading} maxLength={STRUCTURE_LIMITS.fieldChars} onChange={(e) => set({ heading: e.target.value })} />
              <ItemsEditor label='Lines' itemLabel={`${section.heading || `Section ${index + 1}`} line`} items={section.items} onChange={(items) => set({ items })} newItem={newItem} titles />
            </Entry>
          )
        })}
        {sections.length < STRUCTURE_LIMITS.sections && (
          <div>
            <button type='button' className='button button-secondary' onClick={() => update({ sections: [...sections, { id: newId('s'), heading: '', items: [newItem()] }] })}>
              Add a section
            </button>
          </div>
        )}
      </fieldset>

      <div className={profileStyles.actions}>
        <button type='submit' className='button button-primary' disabled={busy !== null} aria-busy={busy === 'saving'}>
          {busy === 'saving' ? 'Saving…' : 'Save my resume'}
        </button>
        {onReadAgain && (
          <button type='button' className='button button-secondary' onClick={onReadAgain} disabled={busy !== null} aria-busy={busy === 'reading'}>
            {busy === 'reading' ? 'Reading…' : 'Read the file again'}
          </button>
        )}
        <p className={profileStyles.saved} aria-live='polite'>
          {saved && reviewedAt && <>Saved. <Link to='/profile'>Back to your profile →</Link></>}
        </p>
      </div>
      {Object.keys(errors).length > 0 && <p role='alert' className={fieldStyles.error}>Some parts need a fix before saving: see the messages above.</p>}
      {error && <p role='alert' className={fieldStyles.error}>{error}</p>}
      {!saved && reviewedAt && <p className={styles.muted}>Last saved {formatDate(reviewedAt)}.</p>}
      {!reviewedAt && <p className={styles.muted}>Not saved yet: nothing is kept until you save.</p>}
    </form>
  )
}

// The parts the resume has something in, in the order the download has them
function partNames (resume: StructuredResume) {
  const names = new Map(resume.sections.map((section) => [section.id, section.heading || 'Untitled section']))
  if (resume.summary.length > 0) names.set('summary', 'Summary')
  if (resume.experience.length > 0) names.set('experience', 'Experience')
  if (resume.education.length > 0) names.set('education', 'Education')
  if (resume.skills.length > 0) names.set('skills', 'Skills')
  return resumeOrder(resume).flatMap((part) => names.get(part) ?? [])
}

// Called with 1 <= index < list.length
function moveUp<T> (list: T[], index: number): T[] {
  return [...list.slice(0, index - 1), list[index]!, list[index - 1]!, ...list.slice(index + 1)]
}

// What the reading left for the user to check: fields it dropped, lines it didn't place
function ReadingNotes ({ notes }: { notes: Notes }) {
  const { unplaced, dropped, truncated } = notes
  if (unplaced.length === 0 && dropped.length === 0 && !truncated) {
    return <p className={styles.notes} role='status'>Every line of your resume was placed. Check each part, then save.</p>
  }
  return (
    <div className={styles.notes} role='status'>
      {truncated && <p>Your resume, or a paragraph in it, is too long to read whole: its end was left out. Add what's missing below.</p>}
      {unplaced.length > 0 && (
        <>
          <p>These lines weren't placed anywhere. Add the ones you need where they belong:</p>
          <ul>{unplaced.map((line, index) => <li key={index}>{line}</li>)}</ul>
        </>
      )}
      {dropped.length > 0 && (
        <>
          <p>Left out because your resume doesn't say it there. Type it in if it's right:</p>
          <ul>{dropped.map((item, index) => <li key={index}>{item.field}: “{item.text}”</li>)}</ul>
        </>
      )}
    </div>
  )
}

interface EntryProps {
  title: string
  error?: string
  onRemove: () => void
  onMoveUp: (() => void) | null
  children: ReactNode
}

function Entry ({ title, error, onRemove, onMoveUp, children }: EntryProps) {
  const headingId = useId()
  return (
    <div className={styles.entry} role='group' aria-labelledby={headingId}>
      <div className={styles.entryHeader}>
        <h3 id={headingId} className={styles.entryTitle}>{title}</h3>
        <div className={styles.entryActions}>
          {onMoveUp && <button type='button' className={styles.linkButton} onClick={onMoveUp} aria-label={`Move up: ${title}`}>Move up</button>}
          <button type='button' className={styles.linkButton} onClick={onRemove} aria-label={`Remove: ${title}`}>Remove</button>
        </div>
      </div>
      {children}
      {error && <p role='alert' className={fieldStyles.error}>{error}</p>}
    </div>
  )
}

interface ItemsEditorProps {
  label: string
  // Each line's accessible name: "Role 1 bullet 2"
  itemLabel: string
  items: ResumeItem[]
  onChange: (items: ResumeItem[]) => void
  newItem: () => ResumeItem
  // A line can be the title of the ones below it: a project over its bullets
  titles?: boolean
}

function ItemsEditor ({ label, itemLabel, items, onChange, newItem, titles = false }: ItemsEditorProps) {
  return (
    <div className={fieldStyles.field}>
      <span className={fieldStyles.label}>{label}</span>
      {items.map((item, index) => (
        <div key={item.id} className={styles.item}>
          <textarea
            className={`input ${styles.itemText} ${titles && item.title ? styles.itemTitle : ''}`}
            rows={2}
            maxLength={STRUCTURE_LIMITS.itemChars}
            aria-label={`${itemLabel} ${index + 1}`}
            value={item.text}
            onChange={(e) => onChange(items.map((i) => (i.id === item.id ? { ...i, text: e.target.value } : i)))}
          />
          <div className={styles.itemActions}>
            <button type='button' className={styles.linkButton} onClick={() => onChange(items.filter((i) => i.id !== item.id))} aria-label={`Remove ${itemLabel.toLowerCase()} ${index + 1}`}>
              Remove
            </button>
            {titles && (
              <button
                type='button'
                className={styles.linkButton}
                onClick={() => onChange(items.map((i) => (i.id === item.id ? { ...i, title: !i.title } : i)))}
                aria-label={`Make ${item.title ? 'bullet' : 'title'}: ${itemLabel} ${index + 1}`}
              >
                {item.title ? 'Make bullet' : 'Make title'}
              </button>
            )}
          </div>
        </div>
      ))}
      {items.length < STRUCTURE_LIMITS.items && (
        <div>
          <button type='button' className={styles.linkButton} onClick={() => onChange([...items, newItem()])}>+ Add a line</button>
        </div>
      )}
    </div>
  )
}

function SkillsField ({ value, error, onChange }: { value: string, error?: string, onChange: (value: string) => void }) {
  const id = useId()
  return (
    <div className={fieldStyles.field}>
      <label htmlFor={id} className={fieldStyles.label}>Skills, separated by commas</label>
      <textarea
        id={id}
        className={`input ${styles.itemText}`}
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? 'true' : undefined}
      />
      {error && <p role='alert' className={fieldStyles.error}>{error}</p>}
    </div>
  )
}
