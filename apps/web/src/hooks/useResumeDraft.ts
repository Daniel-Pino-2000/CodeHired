import { useEffect, useState } from 'react'
import type { ResumeChanges } from '../services/agent.ts'
import { ApiError } from '../services/api.ts'
import { getResumeText, getReviewedResume } from '../services/resume.ts'
import { signOutOn401 } from '../store/authStore.ts'
import { linesDraft, structuredDraft, type ResumeDraft } from '../utils/resumeDraft.ts'
import { contactLines, joinWrapped, matchesReviewed, matchesSources, resumeLines } from '../utils/tailorExport.ts'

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

export type DraftState = { status: 'loading' } | { status: 'ready', draft: ResumeDraft } | { status: 'error', message: string }

// `ready`: a draft the page has already (the sample demo, #230): nothing is loaded
export function useResumeDraft (result: ResumeChanges, changed: string, ready?: ResumeDraft) {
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
