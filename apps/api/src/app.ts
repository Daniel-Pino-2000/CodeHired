import express from 'express'
import { CONFIG } from './config.js'
import type { RateLimitOptions } from './middlewares/auth.js'
import { cors } from './middlewares/cors.js'
import { errorHandler, notFound } from './middlewares/errors.js'
import { createAccountRouter } from './routes/account.js'
import { type AdminRouterOptions, createAdminRouter } from './routes/admin.js'
import { type AiRouterOptions, createAiRouter } from './routes/ai.js'
import { alertsRouter } from './routes/alerts.js'
import { type AuthRouterOptions, createAuthRouter } from './routes/auth.js'
import { companiesRouter } from './routes/companies.js'
import { digestRouter } from './routes/digest.js'
import { jobsRouter } from './routes/jobs.js'
import { meRouter } from './routes/me.js'
import { createResumeRouter, type ResumeRouterOptions } from './routes/resume.js'
import { createResumeStorage } from './resume/storage.js'
import { sourcesRouter } from './routes/sources.js'
import { verificationMailFromConfig } from './verification/send.js'

// The app is created separately from `listen()` so tests can import it without opening a port
export function createApp ({ authRateLimit, ai, admin, resume, verification = verificationMailFromConfig(), resendLimits }: {
  authRateLimit?: RateLimitOptions
  admin?: AdminRouterOptions
  ai?: AiRouterOptions
  resume?: Partial<ResumeRouterOptions>
  // How verification links are emailed (#182): tests pass a fake mailer, or null for none
  verification?: AuthRouterOptions['verification']
  resendLimits?: AuthRouterOptions['resendLimits']
} = {}) {
  const app = express()

  app.disable('x-powered-by')
  app.set('trust proxy', CONFIG.TRUST_PROXY)
  app.use(cors())
  app.use(express.json())

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  app.use('/jobs', jobsRouter)
  app.use('/companies', companiesRouter)
  app.use('/sources', sourcesRouter)
  app.use('/auth', createAuthRouter({ rateLimit: authRateLimit, verification, resendLimits }))
  const resumeOptions = { storage: createResumeStorage(), ...resume }
  app.use('/me/resume', createResumeRouter(resumeOptions))
  app.use('/me', createAccountRouter({ storage: resumeOptions.storage, rateLimit: authRateLimit }))
  app.use('/me', meRouter)
  app.use('/ai', createAiRouter(ai))
  app.use('/alerts', alertsRouter)
  app.use('/digest', digestRouter)
  app.use('/admin', createAdminRouter(admin))

  app.use(notFound)
  app.use(errorHandler)

  return app
}
