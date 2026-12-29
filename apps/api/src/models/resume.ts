import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import type { ResumeContentType, ReviewedResume, StructuredResume } from '../types.js'
import { NOT_READ, type Education } from '../utils/degrees.js'

export interface StoredResume {
  pathname: string
  fileName: string
  contentType: ResumeContentType
  sizeBytes: number
  text: string
  textTruncated: boolean
  uploadedAt: string
}

function toStoredResume (row: Row): StoredResume {
  return {
    pathname: String(row.blob_pathname),
    fileName: String(row.file_name),
    contentType: String(row.content_type) as ResumeContentType,
    sizeBytes: Number(row.size_bytes),
    text: String(row.text),
    textTruncated: Number(row.text_truncated) === 1,
    uploadedAt: String(row.uploaded_at)
  }
}

// The `resumes` table: one uploaded resume per user. The file is in Blob storage; see ResumeService.
export class ResumeModel {
  static async get (userId: number): Promise<StoredResume | null> {
    const { rows } = await db.execute({ sql: 'SELECT * FROM resumes WHERE user_id = ?', args: [userId] })
    return rows.length > 0 ? toStoredResume(rows[0]) : null
  }

  // Saves the new file's row in place of the old one; returns the old file's pathname to delete
  static async replace (userId: number, resume: Omit<StoredResume, 'uploadedAt'>): Promise<{ saved: StoredResume, previousPathname: string | null }> {
    const previous = await ResumeModel.get(userId)
    const { rows } = await db.execute({
      sql: `
        INSERT INTO resumes (user_id, blob_pathname, file_name, content_type, size_bytes, text, text_truncated)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          blob_pathname  = excluded.blob_pathname,
          file_name      = excluded.file_name,
          content_type   = excluded.content_type,
          size_bytes     = excluded.size_bytes,
          text           = excluded.text,
          text_truncated = excluded.text_truncated,
          uploaded_at    = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        RETURNING *
      `,
      args: [userId, resume.pathname, resume.fileName, resume.contentType, resume.sizeBytes, resume.text, resume.textTruncated ? 1 : 0]
    })
    // The structure the user reviewed described the old file (#135)
    await ResumeStructureModel.remove(userId)
    const previousPathname = previous && previous.pathname !== resume.pathname ? previous.pathname : null
    return { saved: toStoredResume(rows[0]), previousPathname }
  }

  static async remove (userId: number): Promise<void> {
    await ResumeStructureModel.remove(userId)
    // Its vector (#233) goes with it
    await db.execute({ sql: 'DELETE FROM resume_embeddings WHERE user_id = ?', args: [userId] })
    await db.execute({ sql: 'DELETE FROM resumes WHERE user_id = ?', args: [userId] })
  }
}

// The `resume_structures` table: the structured resume the user confirmed for their uploaded file
// (#135). The JSON was checked by the controller's schema before it was saved.
export class ResumeStructureModel {
  // The one saved for this upload, or null
  static async get (userId: number, uploadedAt: string): Promise<ReviewedResume | null> {
    const { rows } = await db.execute({
      sql: 'SELECT * FROM resume_structures WHERE user_id = ? AND uploaded_at = ?',
      args: [userId, uploadedAt]
    })
    if (rows.length === 0) return null
    return {
      resume: JSON.parse(String(rows[0].data)) as StructuredResume,
      uploadedAt: String(rows[0].uploaded_at),
      reviewedAt: String(rows[0].reviewed_at)
    }
  }

  static async save (userId: number, uploadedAt: string, resume: StructuredResume): Promise<ReviewedResume> {
    const { rows } = await db.execute({
      sql: `
        INSERT INTO resume_structures (user_id, uploaded_at, data) VALUES (?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          uploaded_at = excluded.uploaded_at,
          data        = excluded.data,
          reviewed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        RETURNING reviewed_at
      `,
      args: [userId, uploadedAt, JSON.stringify(resume)]
    })
    return { resume, uploadedAt, reviewedAt: String(rows[0].reviewed_at) }
  }

  static async remove (userId: number): Promise<void> {
    await db.execute({ sql: 'DELETE FROM resume_structures WHERE user_id = ?', args: [userId] })
  }
}

// The degrees of the resume the user has reviewed, for the digest's checks (#362). A failure leaves a
// degree for the user to check: the digest doesn't need it
export async function educationOf (userId: number): Promise<Education> {
  try {
    const file = await ResumeModel.get(userId)
    if (!file) return { status: 'no_resume', degrees: [] }
    const reviewed = await ResumeStructureModel.get(userId, file.uploadedAt)
    if (!reviewed) return { status: 'not_reviewed', degrees: [] }
    return { status: 'reviewed', degrees: reviewed.resume.education.map(({ degree, start, end }) => ({ degree, start, end })) }
  } catch (error) {
    console.error(`Could not read the education of user ${userId}: ${(error as Error).name}`)
    return NOT_READ
  }
}
