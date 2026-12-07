import { Router } from 'express'
import type { LanguageModel } from 'ai'
import { createSummaryModel, SUMMARY_MESSAGES, SUMMARY_TIMEOUT, type SummaryTimeout } from '../ai/summary.js'
import { CONFIG } from '../config.js'
import { createSummaryHandler } from '../controllers/ai.js'
import { createCallBudget } from '../ingest/budget.js'
import { ipRateLimit, type RateLimitOptions } from '../middlewares/rate-limit.js'

export interface AiRouterOptions {
  // The summary model; null when none is set up. Tests pass a fake one.
  model?: LanguageModel | null
  rateLimit?: RateLimitOptions
  // Model calls per UTC day, counted in `api_usage` like the ingestion sources' quotas
  dailyLimit?: number
  timeout?: SummaryTimeout
}

// A function, so every app (and every test) gets its own rate-limit counters
export function createAiRouter ({
  model = createSummaryModel(),
  rateLimit = CONFIG.AI_SUMMARY_RATE_LIMIT,
  dailyLimit = CONFIG.AI_SUMMARY_DAILY_LIMIT,
  timeout = SUMMARY_TIMEOUT
}: AiRouterOptions = {}) {
  const router = Router()
  const budget = createCallBudget('ai-summary', { day: dailyLimit })

  router.get(
    '/summary/:jobId',
    ipRateLimit(rateLimit, { message: SUMMARY_MESSAGES.rateLimited }),
    createSummaryHandler({ model, budget, timeout })
  )

  return router
}
