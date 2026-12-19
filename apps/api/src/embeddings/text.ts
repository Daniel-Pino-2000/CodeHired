import { createHash } from 'node:crypto'

// What is embedded for a job (#233): its title, its technologies and the start of its description,
// where postings say what the role is. The model reads at most 256 word pieces, about 1,000
// characters of English, so more text would only be cut.
//
// Change JOB_TEXT_VERSION with the text: every stored job vector then counts as changed, and the
// next `pnpm embed` embeds every job again.
export const JOB_TEXT_VERSION = 1

const DESCRIPTION_CHARS = 1200

export interface JobTextInput {
  title: string
  technologies: readonly string[]
  description: string
}

export function jobText ({ title, technologies, description }: JobTextInput): string {
  const parts = [title.trim()]
  if (technologies.length > 0) parts.push(`Skills: ${technologies.join(', ')}.`)
  const text = description.replace(/\s+/g, ' ').trim()
  if (text) parts.push(text.length > DESCRIPTION_CHARS ? `${text.slice(0, DESCRIPTION_CHARS).replace(/\s+\S*$/, '')}…` : text)
  return parts.join('\n')
}

// `job_embeddings.text_hash`: the text version and the job's `content_hash` (jobs from the seed
// have none: their id stands in)
export const jobTextHash = (contentHash: string | null, id: string) => `v${JOB_TEXT_VERSION}:${contentHash ?? `id:${id}`}`

// `resume_embeddings.text_hash`
export const resumeTextHash = (text: string) => createHash('sha256').update(text).digest('hex')

// float32s <-> the bytes of an F32_BLOB column
export const toBlob = (vector: Float32Array) => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)

export function fromBlob (value: unknown): Float32Array {
  if (value instanceof ArrayBuffer) return new Float32Array(value.slice(0))
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
    return new Float32Array(bytes.buffer)
  }
  throw new Error('Not a vector blob')
}
