import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type { HandleUploadPresignedBody } from '@vercel/blob/client'
import type { Request, Response } from 'express'
import { z } from 'zod'
import { CONFIG } from '../config.js'
import type { EmbedderSource } from '../embeddings/embedder.js'
import { tagTechnologies } from '../ingest/technologies.js'
import { EmbeddingModel } from '../models/embedding.js'
import { ProfileModel } from '../models/profile.js'
import { ResumeModel, ResumeStructureModel, type StoredResume } from '../models/resume.js'
import { contactLocation } from '../resume/contact.js'
import { extractResumeText, RESUME_EXTENSIONS, UnreadableResumeError } from '../resume/extract.js'
import { type ResumeStorage, ResumeTooLargeError } from '../resume/storage.js'
import type { ResumeFile, ResumeStatus, ResumeText } from '../types.js'

// Uploaded resume files (#114). Uploading takes two requests, because a 5 MB file is more than a
// Vercel Function accepts in a request body:
//
// 1. POST /me/resume/upload-url: @vercel/blob/client's `uploadPresigned` asks for a presigned URL
//    for `resumes/<user id>/<uuid>.<pdf|docx>`, and sends the file straight to the private store.
// 2. POST /me/resume { pathname, fileName }: the API reads the file back, checks its type by its
//    first bytes, extracts its text and saves it in place of the previous one, whose file it deletes.
//
// The file is only ever read back through GET /me/resume/file, by its owner. Its contents never
// reach the logs: errors about a file name the step that failed, never what the file holds.

export const NOT_SET_UP = "Resume uploads aren't set up yet. Paste a link to your resume instead."

const MAX_SUGGESTED_SKILLS = 20

// Each user's files live under their own prefix, so one user can never upload over, confirm or
// read another's
const userPrefix = (userId: number) => `resumes/${userId}/`
const pathnamePattern = (userId: number) => new RegExp(`^resumes/${userId}/[0-9a-f-]{36}\\.(pdf|docx)$`)

const confirmSchema = z.object({
  pathname: z.string().max(200),
  fileName: z.string().trim().min(1).max(255)
})

const uploadUrlSchema = z.object({
  type: z.literal('blob.generate-presigned-url'),
  payload: z.object({
    pathname: z.string().max(200),
    multipart: z.literal(false).optional()
  }).loose()
})

// The name shown and downloaded: no folders or control characters, with the extension of the
// type the file really is
export function cleanFileName (name: string, extension: string) {
  const base = name.split(/[\\/]/).pop()!
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '')
    .replace(/\.(pdf|docx?)$/i, '')
    .trim()
    .slice(0, 120)
  return `${base || 'resume'}.${extension}`
}

// `filename=` for old browsers (ASCII only) and `filename*=` with the real name
export function attachmentHeader (fileName: string) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

async function toResumeFile (userId: number, resume: StoredResume): Promise<ResumeFile> {
  const { skills, location } = await ProfileModel.get(userId)
  const have = new Set(skills)
  const reviewed = await ResumeStructureModel.get(userId, resume.uploadedAt)
  return {
    fileName: resume.fileName,
    contentType: resume.contentType,
    sizeBytes: resume.sizeBytes,
    uploadedAt: resume.uploadedAt,
    hasText: resume.text.length > 0,
    suggestedSkills: tagTechnologies(resume.text).filter((slug) => !have.has(slug)).slice(0, MAX_SUGGESTED_SKILLS),
    reviewedAt: reviewed?.reviewedAt ?? null,
    suggestedLocation: reviewed && !location ? contactLocation(resume.text, reviewed.resume.name) : null
  }
}

// Deletes every file the user has in the store (uploads never confirmed too), then the row.
// Account deletion must call this before removing the user: the row would go with the user, the
// file would stay. Listing is an "advanced" Blob operation (2,000 a month on Hobby), so only
// removal lists; replacing a file deletes the previous one by its known pathname.
export async function removeResumeFiles (storage: ResumeStorage, userId: number) {
  await storage.remove(await storage.list(userPrefix(userId)))
  await ResumeModel.remove(userId)
}

// A failure here only leaves the old file behind, which removing the resume deletes: the upload
// still succeeds
async function removeReplacedFile (storage: ResumeStorage, userId: number, pathname: string) {
  try {
    await storage.remove([pathname])
  } catch (error) {
    console.error(`Couldn't delete the replaced resume file of user ${userId}:`, error instanceof Error ? error.message : error)
  }
}

// The new resume's vector (#233), so its matches are ready when the page opens. A failure only
// leaves it to be made on first use (GET /me/matches): the upload still succeeds.
async function embedResume (embedder: EmbedderSource | undefined, userId: number, text: string) {
  if (!embedder || text.trim() === '') return
  try {
    const model = await embedder()
    if (model) await EmbeddingModel.saveResumeVector(userId, model.model, text, await model.embedLong(text))
  } catch (error) {
    console.error(`Couldn't embed the resume of user ${userId}:`, error instanceof Error ? error.message : error)
  }
}

export function createResumeController (storage: ResumeStorage | null, embedder?: EmbedderSource) {
  return {
    async get (req: Request, res: Response) {
      const userId = req.user!.id
      const resume = await ResumeModel.get(userId)
      const status: ResumeStatus = {
        uploadsEnabled: storage !== null,
        maxSizeBytes: CONFIG.RESUME.MAX_BYTES,
        file: resume ? await toResumeFile(userId, resume) : null
      }
      return res.json(status)
    },

    async uploadUrl (req: Request, res: Response) {
      if (!storage) return res.status(503).json({ error: NOT_SET_UP })
      const result = uploadUrlSchema.safeParse(req.body)
      if (!result.success || !pathnamePattern(req.user!.id).test(result.data.payload.pathname)) {
        return res.status(400).json({ error: 'Invalid upload request' })
      }
      const { pathname } = result.data.payload
      const body = result.data as HandleUploadPresignedBody
      return res.json(await storage.presignUpload(body, { pathname, maxBytes: CONFIG.RESUME.MAX_BYTES }))
    },

    async confirm (req: Request, res: Response) {
      if (!storage) return res.status(503).json({ error: NOT_SET_UP })
      const userId = req.user!.id
      const result = confirmSchema.safeParse(req.body)
      if (!result.success || !pathnamePattern(userId).test(result.data.pathname)) {
        return res.status(400).json({ error: 'Invalid request body' })
      }
      const { pathname, fileName } = result.data

      let bytes: Uint8Array | null
      try {
        bytes = await storage.read(pathname, CONFIG.RESUME.MAX_BYTES)
      } catch (error) {
        if (!(error instanceof ResumeTooLargeError)) throw error
        await storage.remove([pathname])
        return res.status(413).json({ error: 'The file is larger than 5 MB' })
      }
      if (!bytes) return res.status(404).json({ error: 'The upload was not found. Try again.' })

      let extracted
      try {
        extracted = await extractResumeText(bytes)
      } catch (error) {
        if (!(error instanceof UnreadableResumeError)) throw error
        await storage.remove([pathname])
        return res.status(400).json({ error: error.message })
      }

      const { saved, previousPathname } = await ResumeModel.replace(userId, {
        pathname,
        fileName: cleanFileName(fileName, RESUME_EXTENSIONS[extracted.contentType]),
        contentType: extracted.contentType,
        sizeBytes: bytes.byteLength,
        text: extracted.text,
        textTruncated: extracted.truncated
      })
      if (previousPathname) await removeReplacedFile(storage, userId, previousPathname)
      await embedResume(embedder, userId, saved.text)
      return res.status(201).json(await toResumeFile(userId, saved))
    },

    // Streams the file through the API: the browser never gets a URL into the store
    async download (req: Request, res: Response) {
      const resume = await ResumeModel.get(req.user!.id)
      const stream = resume && storage ? await storage.stream(resume.pathname) : null
      if (!resume || !stream) return res.status(404).json({ error: 'No resume file' })

      res.set({
        'Content-Type': resume.contentType,
        'Content-Length': String(resume.sizeBytes),
        'Content-Disposition': attachmentHeader(resume.fileName),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox"
      })
      Readable.fromWeb(stream as NodeReadableStream<Uint8Array>)
        .on('error', () => res.destroy())
        .pipe(res)
    },

    async text (req: Request, res: Response) {
      const resume = await ResumeModel.get(req.user!.id)
      if (!resume) return res.status(404).json({ error: 'No resume file' })
      const body: ResumeText = {
        fileName: resume.fileName,
        uploadedAt: resume.uploadedAt,
        text: resume.text,
        truncated: resume.textTruncated
      }
      res.set('Cache-Control', 'private, no-store')
      return res.json(body)
    },

    async remove (req: Request, res: Response) {
      const userId = req.user!.id
      if (!storage) {
        // Without the store the file can't be deleted, so the row that points to it stays
        if (await ResumeModel.get(userId)) return res.status(503).json({ error: "File storage isn't connected here, so the file can't be removed right now." })
        return res.status(204).end()
      }
      await removeResumeFiles(storage, userId)
      return res.status(204).end()
    }
  }
}
