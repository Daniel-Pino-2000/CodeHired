import type { Request, Response } from 'express'
import { streamText, type FinishReason, type LanguageModel } from 'ai'
import {
  modelId,
  SUMMARY_INSTRUCTIONS,
  SUMMARY_MAX_OUTPUT_TOKENS,
  SUMMARY_MESSAGES,
  SUMMARY_REASONING,
  summaryFailure,
  summaryPrompt,
  type SummaryTimeout
} from '../ai/summary.js'
import type { CallBudget } from '../ingest/budget.js'
import { JobModel } from '../models/job.js'
import { JobSummaryModel } from '../models/job-summary.js'
import type { JobDetail } from '../types.js'

const TEXT_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store'
}

interface SummaryHandlerOptions {
  model: LanguageModel | null
  budget: CallBudget
  timeout: SummaryTimeout
}

// GET /ai/summary/:jobId. Answers the summary as plain text, streamed as the model writes it, or
// from the cache (`X-Summary-Source` says which). Errors are JSON `{ error }` with a message the
// web app shows as is.
export function createSummaryHandler ({ model, budget, timeout }: SummaryHandlerOptions) {
  return async (req: Request<{ jobId: string }>, res: Response) => {
    const job = await JobModel.getById(req.params.jobId)
    if (!job) return res.status(404).json({ error: 'Job not found' })

    // Served even when no model is set up: it was paid for already
    const cached = await JobSummaryModel.get(job.id)
    if (cached !== undefined) {
      return res.status(200).set({ ...TEXT_HEADERS, 'X-Summary-Source': 'cache' }).send(cached)
    }

    if (!model) return res.status(503).json({ error: SUMMARY_MESSAGES.notConfigured })

    // Counted before the call, so a burst of requests can't overshoot the day's quota
    if (!(await budget.take())) return res.status(429).json({ error: SUMMARY_MESSAGES.quota })

    await streamSummary(model, job, res, timeout)
  }
}

async function streamSummary (model: LanguageModel, job: JobDetail, res: Response, timeout: SummaryTimeout) {
  const result = streamText({
    model,
    instructions: SUMMARY_INSTRUCTIONS,
    prompt: summaryPrompt(job),
    maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
    reasoning: SUMMARY_REASONING,
    temperature: 0.2,
    // A retry would spend another request of the free quota
    maxRetries: 0,
    // A provider that hangs must not hold the request (and a serverless function) open
    timeout,
    // Errors are handled below, from the stream
    onError: () => {}
  })

  let text = ''
  let finishReason: FinishReason | undefined

  try {
    for await (const part of result.stream) {
      if (part.type === 'error') throw part.error
      if (part.type === 'abort') throw new Error(`Stopped: ${part.reason ?? 'timed out'}`)
      if (part.type === 'finish') finishReason = part.finishReason
      if (part.type !== 'text-delta') continue
      text += part.text

      // The status is only sent with the first words, so a provider that fails at once (a quota,
      // a wrong key) or answers nothing still gets an error status
      if (!res.headersSent) {
        if (text.trim() === '') continue
        res.status(200).set({ ...TEXT_HEADERS, 'X-Summary-Source': 'model' })
        res.flushHeaders()
        res.write(text)
      // A reader who left doesn't stop the model: the summary is still cached, so the quota
      // spent on it isn't lost
      } else if (!res.destroyed) {
        res.write(part.text)
      }
    }
  } catch (error) {
    const failure = summaryFailure(error)
    // The message and status only: the error also holds the request, with the whole posting
    console.error(`AI summary of job ${job.id} failed (${failure}): ${error instanceof Error ? error.message : String(error)}`)
    if (!res.headersSent) {
      return res.status(failure === 'quota' ? 429 : 502).json({ error: SUMMARY_MESSAGES[failure] })
    }
    // Part of it was sent: cutting the connection tells the client it is incomplete
    return res.destroy()
  }

  // Out of tokens or filtered: the lines it did write would read as a whole summary, so they are
  // neither kept nor finished as if complete
  if (finishReason === 'length' || finishReason === 'content-filter') {
    console.error(`AI summary of job ${job.id} stopped early (${finishReason})`)
    if (!res.headersSent) return res.status(502).json({ error: SUMMARY_MESSAGES.incomplete })
    return res.destroy()
  }

  const summary = text.trim()
  if (summary === '') return res.status(502).json({ error: SUMMARY_MESSAGES.empty })

  // Saved before the response ends, so the next request is served from the cache
  await JobSummaryModel.save(job.id, summary, modelId(model))
  res.end()
}
