import { del, get, issueSignedToken, list } from '@vercel/blob'
import { type HandleUploadPresignedBody, handleUploadPresigned } from '@vercel/blob/client'
import { CONFIG } from '../config.js'
import type { ResumeContentType } from '../types.js'
import { DOCX, PDF } from './extract.js'

// Where resume files live: a private Vercel Blob store (#114). Nothing in it has a public URL:
// the browser uploads with a presigned URL scoped to one pathname, and downloads go through the
// API (GET /me/resume/file), which reads the file with the store's credentials.
export interface ResumeStorage {
  // Answers @vercel/blob/client's `uploadPresigned` request for an upload URL to `pathname`
  presignUpload: (body: HandleUploadPresignedBody, upload: { pathname: string, maxBytes: number }) => Promise<unknown>
  // The file's bytes, or null when there is no such file. More than `maxBytes` is an error.
  read: (pathname: string, maxBytes: number) => Promise<Uint8Array | null>
  // The file as a stream, for downloads
  stream: (pathname: string) => Promise<ReadableStream<Uint8Array> | null>
  // Pathnames under a prefix: `resumes/12/`
  list: (prefix: string) => Promise<string[]>
  remove: (pathnames: string[]) => Promise<void>
}

export class ResumeTooLargeError extends Error {}

const ALLOWED_CONTENT_TYPES: ResumeContentType[] = [PDF, DOCX]

// How long the browser has to start its upload after asking for the URL
const UPLOAD_URL_TTL_MS = 5 * 60 * 1000

export function createBlobStorage (): ResumeStorage {
  return {
    async presignUpload (body, { pathname, maxBytes }) {
      return handleUploadPresigned({
        body,
        // Only used to verify upload-completed callbacks, which the API never asks for: the
        // browser confirms its upload with POST /me/resume instead
        webhookPublicKey: process.env.BLOB_WEBHOOK_PUBLIC_KEY || 'unused-no-upload-callbacks',
        request: new Request('https://localhost/'),
        getSignedToken: async () => {
          const validUntil = Date.now() + UPLOAD_URL_TTL_MS
          const token = await issueSignedToken({
            pathname,
            operations: ['put'],
            allowedContentTypes: ALLOWED_CONTENT_TYPES,
            maximumSizeInBytes: maxBytes,
            validUntil
          })
          return {
            token,
            urlOptions: { allowedContentTypes: ALLOWED_CONTENT_TYPES, maximumSizeInBytes: maxBytes, allowOverwrite: false, addRandomSuffix: false, validUntil }
          }
        }
      })
    },

    async read (pathname, maxBytes) {
      // useCache: false reads what was just uploaded, never a cached older copy
      const result = await get(pathname, { access: 'private', useCache: false })
      if (!result || result.statusCode !== 200) return null
      return readCapped(result.stream, maxBytes)
    },

    async stream (pathname) {
      const result = await get(pathname, { access: 'private' })
      return result && result.statusCode === 200 ? result.stream : null
    },

    async list (prefix) {
      const pathnames: string[] = []
      let cursor: string | undefined
      do {
        const page = await list({ prefix, cursor, limit: 100 })
        pathnames.push(...page.blobs.map((blob) => blob.pathname))
        cursor = page.hasMore ? page.cursor : undefined
      } while (cursor)
      return pathnames
    },

    async remove (pathnames) {
      if (pathnames.length > 0) await del(pathnames)
    }
  }
}

// Reads a stream to its end, or throws once it passes `maxBytes`
export async function readCapped (stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > maxBytes) throw new ResumeTooLargeError(`The file is larger than ${maxBytes} bytes`)
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

// The store, when it is connected to the project: Vercel then sets BLOB_STORE_ID (and the SDK
// authenticates with the deployment's OIDC token), or BLOB_READ_WRITE_TOKEN outside Vercel.
// Without either, uploads answer 503 and the profile keeps the link option.
export function createResumeStorage (): ResumeStorage | null {
  return CONFIG.RESUME.STORAGE_CONFIGURED ? createBlobStorage() : null
}
