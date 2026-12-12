import type { Request, Response } from 'express'
import { z } from 'zod'
import { buildDigest } from '../digest/build.js'
import { DigestModel } from '../models/digest.js'
import { ProfileModel } from '../models/profile.js'
import { DIGEST_FREQUENCIES } from '../types.js'
import { toIsoSeconds } from '../utils/dates.js'

const HOUR_MS = 60 * 60 * 1000
const todaySchema = z.object({
  // The last day, or the last week
  days: z.enum(['1', '7']).default('1')
})
const settingsSchema = z.object({ frequency: z.enum(DIGEST_FREQUENCIES) })
const tokenSchema = z.string().trim().min(16).max(64)

// The daily digest (#134). Every handler but unsubscribe runs behind requireAuth.
export class DigestController {
  // GET /me/today: the digest of the jobs first seen in the last day (or week), built on request
  // from the stored readings: no model call
  static async today (req: Request, res: Response) {
    const query = todaySchema.safeParse(req.query)
    if (!query.success) {
      return res.status(400).json({ error: 'Invalid query parameters', details: z.flattenError(query.error).fieldErrors })
    }
    const now = new Date()
    const since = toIsoSeconds(new Date(now.getTime() - Number(query.data.days) * 24 * HOUR_MS))
    const profile = await ProfileModel.get(req.user!.id)
    const candidate = { skills: profile.skills, levels: profile.desiredLevels, workplaces: profile.desiredWorkplaces }
    return res.json(await buildDigest(candidate, since, toIsoSeconds(now), now))
  }

  static async getSettings (req: Request, res: Response) {
    return res.json({ frequency: await DigestModel.frequency(req.user!.id) })
  }

  // PUT /me/digest { frequency: 'daily' | 'weekly' | 'off' }
  static async saveSettings (req: Request, res: Response) {
    const body = settingsSchema.safeParse(req.body)
    if (!body.success) {
      return res.status(400).json({ error: 'Invalid digest settings', details: z.flattenError(body.error).fieldErrors })
    }
    await DigestModel.setFrequency(req.user!.id, body.data.frequency)
    return res.json({ frequency: body.data.frequency })
  }

  // POST /digest/unsubscribe?token=: the link in every digest email (through the web page) and
  // the List-Unsubscribe-Post one-click request of mail clients. Never on GET: mail clients and
  // scanners open links on their own.
  static async unsubscribe (req: Request, res: Response) {
    const token = tokenSchema.safeParse(req.query.token)
    if (!token.success || !(await DigestModel.unsubscribe(token.data))) {
      return res.status(404).json({ error: 'The digest was already turned off' })
    }
    return res.sendStatus(204)
  }
}
