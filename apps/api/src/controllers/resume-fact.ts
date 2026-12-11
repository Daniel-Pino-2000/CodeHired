import type { Request, Response } from 'express'
import { z } from 'zod'
import { ResumeFactModel } from '../models/resume-fact.js'
import type { ResumeFacts } from '../types.js'

// The user's answers to the agent's gap questions (#135), stored as facts they added to their
// resume. The tailoring workflow may use them like resume lines; nothing else reads them. Answers
// are personal data: they never reach the logs.

// Enough for every gap question of many postings; a topic is a slug or `req-<hash>`
export const MAX_FACTS = 200
export const MAX_ANSWER_CHARS = 1000
const TOPIC = /^(?:[a-z0-9][a-z0-9.+#-]{0,59}|req-[0-9a-f]{12})$/

const topicSchema = z.string().regex(TOPIC)
const factSchema = z.object({
  question: z.string().trim().min(1).max(400),
  answer: z.string().trim().min(1).max(MAX_ANSWER_CHARS)
})

export class ResumeFactController {
  static async list (req: Request, res: Response) {
    const body: ResumeFacts = { facts: await ResumeFactModel.list(req.user!.id) }
    res.set('Cache-Control', 'private, no-store')
    return res.json(body)
  }

  // Saves the answer to one question in place of the previous one
  static async put (req: Request, res: Response) {
    const userId = req.user!.id
    const topic = topicSchema.safeParse(req.params.topic)
    const fact = factSchema.safeParse(req.body)
    if (!topic.success || !fact.success) return res.status(400).json({ error: 'Invalid request body' })
    const known = (await ResumeFactModel.list(userId)).some((f) => f.topic === topic.data)
    if (!known && await ResumeFactModel.count(userId) >= MAX_FACTS) {
      return res.status(409).json({ error: `You have ${MAX_FACTS} answers saved. Delete some first.` })
    }
    return res.json(await ResumeFactModel.put(userId, { topic: topic.data, ...fact.data }))
  }

  static async remove (req: Request, res: Response) {
    const topic = topicSchema.safeParse(req.params.topic)
    if (!topic.success || !await ResumeFactModel.remove(req.user!.id, topic.data)) {
      return res.status(404).json({ error: 'No such answer' })
    }
    return res.status(204).end()
  }
}
