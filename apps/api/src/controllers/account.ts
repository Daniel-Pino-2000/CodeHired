import { createHash } from 'node:crypto'
import type { Request, Response } from 'express'
import { ResumeModel } from '../models/resume.js'
import { UserModel } from '../models/user.js'
import type { ResumeStorage } from '../resume/storage.js'
import { deleteAccountSchema } from '../schemas/auth.js'
import { verifyPassword } from '../utils/password.js'
import { readSessionCookie } from '../utils/session.js'
import { endSession } from './auth.js'
import { removeResumeFiles } from './resume.js'

// Deleting an account (#152). The order matters: the resume files first, because they live in the
// Blob store, outside the database. If they can't be deleted nothing else is, and the user can try
// again; once they are gone, one batch deletes every row of the user.

export const STORAGE_NOT_CONNECTED = "File storage isn't connected here, so your resume file can't be deleted. Nothing was deleted."
export const FILES_NOT_DELETED = "Couldn't delete your resume file, so nothing was deleted. Try again in a few minutes."

// The agent's id for a session (apps/agent ApiClient.session_key): the token's sha256, in hex
const sessionKey = (token: string | undefined) => token && createHash('sha256').update(token).digest('hex')

export function createAccountController (storage: ResumeStorage | null) {
  return {
    async remove (req: Request, res: Response) {
      const user = req.user!
      const result = deleteAccountSchema.safeParse(req.body)
      if (!result.success) return res.status(400).json({ error: 'Type your password to delete your account' })

      // 403, not 401: the session is fine, so the web app must not sign the user out
      const credentials = await UserModel.getCredentials(user.email)
      if (!credentials || !(await verifyPassword(credentials.passwordHash, result.data.password))) {
        return res.status(403).json({ error: 'Wrong password' })
      }

      if (storage) {
        try {
          await removeResumeFiles(storage, user.id)
        } catch (error) {
          // The step that failed, never what the files hold
          console.error(`Couldn't delete the resume files of user ${user.id}:`, error instanceof Error ? error.message : error)
          return res.status(502).json({ error: FILES_NOT_DELETED })
        }
      } else if (await ResumeModel.get(user.id)) {
        return res.status(503).json({ error: STORAGE_NOT_CONNECTED })
      }

      await UserModel.delete(user.id, { sessionKey: sessionKey(readSessionCookie(req)) })
      endSession(res)
      return res.status(204).end()
    }
  }
}
