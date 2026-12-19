import { Router } from 'express'
import { CONFIG } from '../config.js'
import { createResumeController } from '../controllers/resume.js'
import { ResumeFactController } from '../controllers/resume-fact.js'
import { ResumeStructureController } from '../controllers/resume-structure.js'
import { requireAuth } from '../middlewares/auth.js'
import { ipRateLimit, type RateLimitOptions } from '../middlewares/rate-limit.js'
import type { EmbedderSource } from '../embeddings/embedder.js'
import type { ResumeStorage } from '../resume/storage.js'

export interface ResumeRouterOptions {
  // The private file store; null when it isn't set up. Tests pass a fake one.
  storage: ResumeStorage | null
  rateLimit?: RateLimitOptions
  // Embeds the resume on upload, for "Jobs that match your resume" (#233)
  embedder?: EmbedderSource
}

// /me/resume: the signed-in user's uploaded resume file (#114). A function, so every app (and
// every test) gets its own storage and rate-limit counters.
export function createResumeRouter ({ storage, rateLimit = CONFIG.RESUME.RATE_LIMIT, embedder }: ResumeRouterOptions) {
  const router = Router()
  const controller = createResumeController(storage, embedder)
  const limit = ipRateLimit(rateLimit, { message: 'Too many uploads, try again later' })

  router.use(requireAuth)
  router.get('/', controller.get)
  router.post('/upload-url', limit, controller.uploadUrl)
  router.post('/', limit, controller.confirm)
  router.get('/file', controller.download)
  router.get('/text', controller.text)
  router.delete('/', limit, controller.remove)
  // Answers to the agent's gap questions (#135)
  router.get('/facts', ResumeFactController.list)
  router.put('/facts/:topic', ResumeFactController.put)
  router.delete('/facts/:topic', ResumeFactController.remove)
  // The structure the user confirmed after the agent read the file (#135)
  router.get('/structured', ResumeStructureController.get)
  router.put('/structured', limit, ResumeStructureController.put)

  return router
}
