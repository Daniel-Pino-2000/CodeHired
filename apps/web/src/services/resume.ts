import type { ResumeContentType, ResumeFact, ResumeFile, ResumeStatus, ResumeText, ReviewedResume, StructuredResume } from '@codehired/shared/api'
import { API_URL } from '../config.ts'
import { deleteJson, getJson, postJson, putJson } from './api.ts'

// The uploaded resume file (#114). The file goes straight from the browser to a private Vercel
// Blob store, through a presigned URL the API hands out for one pathname; then the API reads it
// back, checks it and keeps its text. Downloads come from the API, never from the store.

export const RESUME_PATH = '/me/resume'
// A link, not a fetch: the browser downloads it with the session cookie, as an attachment
export const RESUME_FILE_URL = `${API_URL}${RESUME_PATH}/file`

const TYPES: Record<string, ResumeContentType> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
}
export const RESUME_ACCEPT = '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export class ResumeFileError extends Error {}

const extensionOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''

// The checks the API repeats, made first so a wrong file never leaves the browser
export function checkResumeFile (file: File, maxSizeBytes: number) {
  if (!TYPES[extensionOf(file.name)]) throw new ResumeFileError('Pick a PDF or a Word (.docx) file')
  if (file.size === 0) throw new ResumeFileError('That file is empty')
  if (file.size > maxSizeBytes) throw new ResumeFileError(`That file is larger than ${formatFileSize(maxSizeBytes)}`)
}

export const getResumeStatus = (signal?: AbortSignal) => getJson<ResumeStatus>(RESUME_PATH, { signal })
export const removeResume = () => deleteJson(RESUME_PATH)
// The text kept from the file, which the tailored resume download (#135) is built from
export const getResumeText = (signal?: AbortSignal) => getJson<ResumeText>(`${RESUME_PATH}/text`, { signal })

export async function uploadResume (file: File, userId: number): Promise<ResumeFile> {
  const extension = extensionOf(file.name)
  const pathname = `resumes/${userId}/${crypto.randomUUID()}.${extension}`
  // Loaded on first upload only
  const { uploadPresigned } = await import('@vercel/blob/client')
  try {
    await uploadPresigned(pathname, file, {
      access: 'private',
      contentType: TYPES[extension],
      handleUploadUrl: `${API_URL}${RESUME_PATH}/upload-url`
    })
  } catch {
    throw new ResumeFileError("Couldn't upload the file. Try again.")
  }
  return postJson<ResumeFile>(RESUME_PATH, { pathname, fileName: file.name })
}

export function formatFileSize (bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
}

// Answers to the agent's gap questions (#135), kept as facts the user added to their resume.
// A topic is a technology slug or `req-<hash>`: both are URL-safe.
export const saveResumeFact = (topic: string, question: string, answer: string) =>
  putJson<ResumeFact>(`${RESUME_PATH}/facts/${encodeURIComponent(topic)}`, { question, answer })
export const removeResumeFact = (topic: string) => deleteJson(`${RESUME_PATH}/facts/${encodeURIComponent(topic)}`)

// The structured resume the user reviewed (#135): the agent reads the file (services/agent.ts
// readResume), the user corrects it, and this saves it for the upload it was read from
export const getReviewedResume = (signal?: AbortSignal) => getJson<ReviewedResume>(`${RESUME_PATH}/structured`, { signal })
export const saveReviewedResume = (uploadedAt: string, resume: StructuredResume) =>
  putJson<ReviewedResume>(`${RESUME_PATH}/structured`, { uploadedAt, resume })
