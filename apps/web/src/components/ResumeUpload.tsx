import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { Link } from 'react-router'
import type { ResumeStatus } from '@codehired/shared/api'
import { AiPausedNotice } from './AiPausedNotice.tsx'
import fieldStyles from './Field.module.css'
import { AGENT_URL } from '../config.ts'
import { errorStatus } from '../services/api.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import {
  checkResumeFile,
  formatFileSize,
  getResumeStatus,
  RESUME_ACCEPT,
  RESUME_FILE_URL,
  removeResume,
  ResumeFileError,
  uploadResume
} from '../services/resume.ts'
import { formatDate, technologyLabel } from '../utils/format.ts'
import styles from './ResumeUpload.module.css'

interface ResumeUploadProps {
  userId: number
  // Adds skills found in the resume to the profile form
  onAddSkills: (slugs: string[]) => void
  // Whether the form has a location; without one, the resume's is offered (#358)
  hasLocation?: boolean
  onAddLocation?: (location: string) => void
}

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ready', status: ResumeStatus }

const messageOf = (error: unknown, fallback: string) =>
  error instanceof ResumeFileError || errorStatus(error) === 400 || errorStatus(error) === 413
    ? (error as Error).message
    : fallback

// The resume file on the profile page (#114): upload a PDF or DOCX, or replace, download or remove
// the one there. Until file storage is set up, it says so and the link field below stays the way.
export function ResumeUpload ({ userId, onAddSkills, hasLocation = false, onAddLocation }: ResumeUploadProps) {
  const inputId = useId()
  const hintId = useId()
  const input = useRef<HTMLInputElement>(null)
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [busy, setBusy] = useState<'uploading' | 'removing' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const aiPaused = useAiPaused()
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  const [added, setAdded] = useState(false)
  const [addedLocation, setAddedLocation] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    getResumeStatus(controller.signal)
      .then((status) => setLoad({ state: 'ready', status }))
      .catch(() => { if (!controller.signal.aborted) setLoad({ state: 'error' }) })
    return () => controller.abort()
  }, [attempt])

  if (load.state === 'loading') return <p className={styles.note} aria-busy='true'>Loading your resume file…</p>
  if (load.state === 'error') {
    return (
      <div role='alert' className={styles.note}>
        Couldn't load your resume file.{' '}
        <button type='button' className={styles.linkButton} onClick={() => { setLoad({ state: 'loading' }); setAttempt((n) => n + 1) }}>Try again</button>
      </div>
    )
  }

  const { status } = load
  const { file } = status

  if (!status.uploadsEnabled && !file) {
    return <p className={styles.note}>Resume uploads aren't set up yet. Paste a link to your resume below instead.</p>
  }

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0]
    event.target.value = ''
    if (!picked) return
    setError(null)
    setAdded(false)
    setAddedLocation(false)
    try {
      checkResumeFile(picked, status.maxSizeBytes)
      setBusy('uploading')
      const uploaded = await uploadResume(picked, userId)
      setLoad({ state: 'ready', status: { ...status, file: uploaded } })
    } catch (caught) {
      setError(messageOf(caught, "Couldn't upload the file. Try again."))
    } finally {
      setBusy(null)
    }
  }

  const handleRemove = async () => {
    setError(null)
    setBusy('removing')
    try {
      await removeResume()
      setLoad({ state: 'ready', status: { ...status, file: null } })
      setConfirmingRemove(false)
    } catch {
      setError("Couldn't remove the file. Try again.")
    } finally {
      setBusy(null)
    }
  }

  const pick = () => input.current?.click()

  return (
    <div className={fieldStyles.field}>
      <span className={fieldStyles.label} id={`${inputId}-label`}>Resume file</span>
      <input
        ref={input}
        id={inputId}
        type='file'
        accept={RESUME_ACCEPT}
        className={styles.input}
        onChange={handleFile}
        aria-labelledby={`${inputId}-label`}
        aria-describedby={hintId}
        disabled={busy !== null || !status.uploadsEnabled}
      />

      {file
        ? (
          <div className={styles.file}>
            <span className={styles.icon} aria-hidden='true'>{file.contentType === 'application/pdf' ? 'PDF' : 'DOC'}</span>
            <div className={styles.details}>
              <a href={RESUME_FILE_URL} download={file.fileName} className={styles.name}>{file.fileName}</a>
              <span className={styles.meta}>{formatFileSize(file.sizeBytes)} · uploaded {formatDate(file.uploadedAt)}</span>
            </div>
            <div className={styles.actions}>
              {confirmingRemove
                ? (
                  <>
                    <button type='button' className={`button button-secondary ${styles.danger}`} onClick={handleRemove} disabled={busy !== null} aria-busy={busy === 'removing'}>
                      {busy === 'removing' ? 'Removing…' : 'Remove file'}
                    </button>
                    <button type='button' className='button button-secondary' onClick={() => setConfirmingRemove(false)} disabled={busy !== null}>Keep it</button>
                  </>
                  )
                : (
                  <>
                    {status.uploadsEnabled && (
                      <button type='button' className='button button-secondary' onClick={pick} disabled={busy !== null} aria-busy={busy === 'uploading'}>
                        {busy === 'uploading' ? 'Uploading…' : 'Replace'}
                      </button>
                    )}
                    {status.uploadsEnabled && (
                      <button type='button' className='button button-secondary' onClick={() => setConfirmingRemove(true)} disabled={busy !== null}>Remove</button>
                    )}
                  </>
                  )}
            </div>
          </div>
          )
        : (
          <div>
            <button type='button' className='button button-secondary' onClick={pick} disabled={busy !== null} aria-busy={busy === 'uploading'}>
              {busy === 'uploading' ? 'Uploading…' : 'Upload your resume'}
            </button>
          </div>
          )}

      <p id={hintId} className={fieldStyles.hint}>
        PDF or Word (.docx), up to {formatFileSize(status.maxSizeBytes)}. Private: only you can download it. CodeHired reads its
        text to check how well jobs fit you.
      </p>

      {error && <p role='alert' className={fieldStyles.error}>{error}</p>}

      {file && file.hasText && (
        <p className={styles.review}>
          {file.reviewedAt
            ? <>Reviewed {formatDate(file.reviewedAt)}. <Link to='/profile/resume'>Edit your resume's sections</Link></>
            : <>Check that CodeHired reads your roles and bullets right. <Link to='/profile/resume'>Review how CodeHired reads it →</Link></>}
        </p>
      )}

      {/* While the AI features are paused, why the link is gone (#220) */}
      {file && file.hasText && AGENT_URL !== null && aiPaused && <AiPausedNotice compact />}
      {file && file.hasText && AGENT_URL !== null && !aiPaused && (
        <p className={styles.review}>
          <Link to='/profile/strengthen'>Strengthen my resume for my target roles →</Link> Changes that bring out what
          the jobs recommended for you ask for, only from what your resume says.
        </p>
      )}

      {file && !file.hasText && (
        <p className={styles.note}>No text could be read from this file (is it a scan?), so it can't be used to check your fit.</p>
      )}

      {file && file.suggestedSkills.length > 0 && (
        <div className={styles.suggestions}>
          <p>Skills in your resume that your profile doesn't list:</p>
          <ul className={styles.tags} aria-label='Skills found in your resume'>
            {file.suggestedSkills.map((slug) => <li key={slug} className='tag'>{technologyLabel(slug)}</li>)}
          </ul>
          {added
            ? <p className={styles.added} role='status'>Added. Save your profile to keep them.</p>
            : <button type='button' className='button button-secondary' onClick={() => { onAddSkills(file.suggestedSkills); setAdded(true) }}>Add them to your skills</button>}
        </div>
      )}

      {file?.suggestedLocation && onAddLocation && (addedLocation || !hasLocation) && (
        <div className={styles.suggestions}>
          <p>Your profile has no location. Your resume says <strong>{file.suggestedLocation}</strong>.</p>
          {addedLocation
            ? <p className={styles.added} role='status'>Added. Save your profile to keep it.</p>
            : <button type='button' className='button button-secondary' onClick={() => { onAddLocation(file.suggestedLocation!); setAddedLocation(true) }}>Use it as your location</button>}
        </div>
      )}
    </div>
  )
}
