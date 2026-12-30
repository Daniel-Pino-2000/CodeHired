import type { Request, Response } from 'express'
import { z } from 'zod'
import { JobModel } from '../models/job.js'
import { PastedPostingModel } from '../models/pasted-posting.js'
import type { PastedPostingResponse } from '../types.js'

type JobIdParams = { jobId: string }

// Long postings are about this long; the fit check reads as much of it as of any posting
export const MAX_POSTING_CHARS = 20_000
// Less than this is a title or a slip, not a posting
export const MIN_POSTING_CHARS = 100
export const MAX_PASTED_POSTINGS = 200

// Plain text only: line breaks and tabs stay, other control characters go
const pastedPostingSchema = z.object({
  text: z.string()
    // The clean-up below only makes it shorter
    .max(MAX_POSTING_CHARS * 2)
    .transform((text) => text
      .replace(/\r\n?/g, '\n')
      .replace(/[^\P{Cc}\n\t]/gu, '')
      .replace(/[^\S\n]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim())
    .pipe(z.string()
      .min(MIN_POSTING_CHARS, `Paste the whole description: at least ${MIN_POSTING_CHARS} characters`)
      .max(MAX_POSTING_CHARS, `Paste at most ${MAX_POSTING_CHARS.toLocaleString('en-US')} characters`))
})

// The full posting the signed-in user pasted for a job whose source shares only a preview (#359),
// behind requireAuth. Theirs alone: their fit check and tailoring read it through the agent.
export class PastedPostingController {
  static async get (req: Request<JobIdParams>, res: Response) {
    const body: PastedPostingResponse = { posting: await PastedPostingModel.get(req.user!.id, req.params.jobId) }
    res.set('Cache-Control', 'private, no-store')
    return res.json(body)
  }

  static async put (req: Request<JobIdParams>, res: Response) {
    const result = pastedPostingSchema.safeParse(req.body)
    if (!result.success) {
      const details = z.flattenError(result.error).fieldErrors
      return res.status(400).json({ error: details.text?.[0] ?? 'Invalid request body', details })
    }
    const userId = req.user!.id
    const { jobId } = req.params
    const job = await JobModel.getById(jobId)
    if (!job) return res.status(404).json({ error: 'Job not found' })
    if (!job.previewOnly) return res.status(409).json({ error: 'CodeHired already has the full description of this job' })
    if (!await PastedPostingModel.hasRoom(userId, jobId, MAX_PASTED_POSTINGS)) {
      return res.status(409).json({ error: `You have ${MAX_PASTED_POSTINGS} pasted postings. Remove some first.` })
    }
    const body: PastedPostingResponse = { posting: await PastedPostingModel.put(userId, jobId, result.data.text) }
    res.set('Cache-Control', 'private, no-store')
    return res.json(body)
  }

  // Idempotent: removing a text that isn't there is not an error
  static async remove (req: Request<JobIdParams>, res: Response) {
    await PastedPostingModel.remove(req.user!.id, req.params.jobId)
    return res.sendStatus(204)
  }
}
