import express from 'express'
import { CONFIG } from './config.js'
import type { RateLimitOptions } from './middlewares/auth.js'
import { type EmbedderSource, sharedEmbedder } from './embeddings/embedder.js'
import { cors } from './middlewares/cors.js'
import { errorHandler, notFound } from './middlewares/errors.js'
import { createAccountRouter } from './routes/account.js'
import { type AdminRouterOptions, createAdminRouter } from './routes/admin.js'
import { type AiRouterOptions, createAiRouter } from './routes/ai.js'
import { alertsRouter } from './routes/alerts.js'
import { type AuthRouterOptions, createAuthRouter } from './routes/auth.js'
import { companiesRouter } from './routes/companies.js'
import { digestRouter } from './routes/digest.js'
import { createJobsRouter } from './routes/jobs.js'
import { createMatchesRouter } from './routes/matches.js'
import { meRouter } from './routes/me.js'
import { createResumeRouter, type ResumeRouterOptions } from './routes/resume.js'
import { createResumeStorage } from './resume/storage.js'
import { sourcesRouter } from './routes/sources.js'
import { verificationMailFromConfig } from './verification/send.js'

// The app is created separately from `listen()` so tests can import it without opening a port
export function createApp ({ authRateLimit, ai, admin, resume, verification = verificationMailFromConfig(), resendLimits, embedder = sharedEmbedder }: {
  authRateLimit?: RateLimitOptions
  // The sentence-embedding model (#233), loaded on first use; tests pass a fake one
  embedder?: EmbedderSource
  admin?: AdminRouterOptions
  ai?: AiRouterOptions
  resume?: Partial<ResumeRouterOptions>
  // How verification links are emailed (#182): tests pass a fake mailer, or null for none
  verification?: AuthRouterOptions['verification']
  resendLimits?: AuthRouterOptions['resendLimits']
} = {}) {
  const app = express()
  let loadedOnce = false

  app.disable('x-powered-by')
  app.set('trust proxy', CONFIG.TRUST_PROXY)
  app.use(cors())
  app.use(express.json())

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  // Whether the embedding model runs here, and how long it took to load (#233). Answers without
  // the database. `coldStart` is true on the request that loaded the model.
  app.get('/health/embeddings', async (_req, res) => {
    const wasLoaded = loadedOnce
    const started = performance.now()
    const model = await embedder()
    const loadMs = Math.round(performance.now() - started)
    loadedOnce = true
    if (!model) return res.status(503).json({ status: 'unavailable' })
    const embedStarted = performance.now()
    await model.embed(['Senior backend engineer, Go and Kafka, remote'], 'query')
    res.json({
      status: 'ok',
      model: model.model,
      coldStart: !wasLoaded,
      loadMs: wasLoaded ? 0 : loadMs,
      embedMs: Math.round(performance.now() - embedStarted),
      sinceProcessStartMs: Math.round(performance.now())
    })
  })

  app.use('/jobs', createJobsRouter(embedder))
  app.use('/companies', companiesRouter)
  app.use('/sources', sourcesRouter)
  app.use('/auth', createAuthRouter({ rateLimit: authRateLimit, verification, resendLimits }))
  const resumeOptions = { storage: createResumeStorage(), embedder, ...resume }
  app.use('/me/resume', createResumeRouter(resumeOptions))
  app.use('/me', createAccountRouter({ storage: resumeOptions.storage, rateLimit: authRateLimit }))
  app.use('/me/matches', createMatchesRouter(embedder))
  app.use('/me', meRouter)
  app.use('/ai', createAiRouter(ai))
  app.use('/alerts', alertsRouter)
  app.use('/digest', digestRouter)
  app.use('/admin', createAdminRouter(admin))

  app.use(notFound)
  app.use(errorHandler)

  return app
}
