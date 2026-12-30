import type { PastedPostingResponse } from '@codehired/shared/api'
import { deleteJson, getJson, putJson } from './api.ts'

// The full posting the signed-in user pasted for a job whose source shares only a preview (#359).
// Only their own fit check and tailoring read it.

// What the API accepts (apps/api/src/controllers/pasted-posting.ts)
export const MIN_POSTING_CHARS = 100
export const MAX_POSTING_CHARS = 20_000

const pathOf = (jobId: string) => `/me/postings/${encodeURIComponent(jobId)}`

export const getPastedPosting = async (jobId: string, signal?: AbortSignal) =>
  (await getJson<PastedPostingResponse>(pathOf(jobId), { signal })).posting
export const savePastedPosting = async (jobId: string, text: string) =>
  (await putJson<PastedPostingResponse>(pathOf(jobId), { text })).posting
export const removePastedPosting = (jobId: string) => deleteJson(pathOf(jobId))
