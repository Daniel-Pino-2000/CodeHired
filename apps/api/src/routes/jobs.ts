import { Router } from 'express'
import { createJobController } from '../controllers/job.js'
import type { EmbedderSource } from '../embeddings/embedder.js'

// A function, so tests can pass a fake embedding model (#233)
export function createJobsRouter (embedder: EmbedderSource) {
  const router = Router()
  const controller = createJobController(embedder)
  router.get('/', controller.getAll)
  router.get('/:id', controller.getById)
  return router
}
