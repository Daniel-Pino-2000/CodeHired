import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Tokenizer } from '@huggingface/tokenizers'
import { modelDir, modelFilesPresent, modelsRoot } from './files.js'
import { EMBEDDING_MODEL, type EmbeddingModel } from './models.js'

// Turns text into unit-length vectors (#233). `document` is a job or a resume, `query` is what
// someone typed in the search box (some models want a prefix before queries).
export interface Embedder {
  // The id stored with every vector (EmbeddingModel.id)
  readonly model: string
  readonly dimensions: number
  embed (texts: readonly string[], kind: 'document' | 'query'): Promise<Float32Array[]>
  // One vector for a long text: the mean of its pieces' vectors, scaled to unit length again.
  // Resumes are read this way, so the whole resume counts, not only its first lines.
  embedLong (text: string, maxPieces?: number): Promise<Float32Array>
}

// Load timings, for the cold-start numbers in docs/agent_eval.md and the Server-Timing header
export interface EmbedderLoad {
  importMs: number
  loadMs: number
}

const MAX_PIECES = 8

export function normalize (vector: Float32Array): Float32Array {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  if (length > 0) for (let i = 0; i < vector.length; i++) vector[i] /= length
  return vector
}

export function meanOf (vectors: readonly Float32Array[], dimensions: number): Float32Array {
  const mean = new Float32Array(dimensions)
  for (const vector of vectors) for (let i = 0; i < dimensions; i++) mean[i] += vector[i]
  return normalize(mean)
}

export const cosine = (a: Float32Array, b: Float32Array) => {
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return dot
}

// The model in ONNX Runtime's native CPU build. `onnxruntime-node` is imported only here, when the
// first vector is needed, so the API starts (and every other route answers) on a machine where it
// cannot load.
export async function createOnnxEmbedder (
  model: EmbeddingModel = EMBEDDING_MODEL,
  { root = modelsRoot(), threads = 1 }: { root?: string, threads?: number } = {}
): Promise<Embedder & { load: EmbedderLoad }> {
  const started = performance.now()
  const ort = await import('onnxruntime-node')
  const imported = performance.now()

  const dir = modelDir(model, root)
  const [tokenizerJson, tokenizerConfig] = await Promise.all([
    readFile(path.join(dir, 'tokenizer.json'), 'utf8'),
    readFile(path.join(dir, 'tokenizer_config.json'), 'utf8')
  ])
  const tokenizer = new Tokenizer(JSON.parse(tokenizerJson), JSON.parse(tokenizerConfig))
  const session = await ort.InferenceSession.create(path.join(dir, 'model.onnx'), {
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    graphOptimizationLevel: 'all'
  })
  const loaded = performance.now()

  const cls = tokenizer.token_to_id('[CLS]')
  const sep = tokenizer.token_to_id('[SEP]')
  if (cls === undefined || sep === undefined) throw new Error(`${model.id}: the tokenizer has no [CLS] or [SEP]`)
  const needsTokenTypes = session.inputNames.includes('token_type_ids')

  // Word pieces without [CLS] and [SEP]
  const tokenize = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).ids

  async function run (pieces: readonly number[][]): Promise<Float32Array[]> {
    const sequences = pieces.map((ids) => [cls!, ...ids.slice(0, model.maxTokens - 2), sep!])
    const width = Math.max(...sequences.map((ids) => ids.length))
    const size = sequences.length * width
    const inputIds = new BigInt64Array(size)
    const attention = new BigInt64Array(size)
    sequences.forEach((ids, row) => ids.forEach((id, column) => {
      inputIds[row * width + column] = BigInt(id)
      attention[row * width + column] = 1n
    }))
    const shape = [sequences.length, width]
    const feeds: Record<string, InstanceType<typeof ort.Tensor>> = {
      input_ids: new ort.Tensor('int64', inputIds, shape),
      attention_mask: new ort.Tensor('int64', attention, shape)
    }
    if (needsTokenTypes) feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(size), shape)

    const output = (await session.run(feeds))[session.outputNames[0]]
    const hidden = output.data as Float32Array
    const dimensions = output.dims[2]
    return sequences.map((ids, row) => {
      const vector = new Float32Array(dimensions)
      const offset = row * width * dimensions
      if (model.pooling === 'cls') {
        vector.set(hidden.subarray(offset, offset + dimensions))
      } else {
        // Padding is left out of the mean
        for (let token = 0; token < ids.length; token++) {
          for (let i = 0; i < dimensions; i++) vector[i] += hidden[offset + token * dimensions + i]
        }
        for (let i = 0; i < dimensions; i++) vector[i] /= ids.length
      }
      return normalize(vector)
    })
  }

  return {
    model: model.id,
    dimensions: model.dimensions,
    load: { importMs: Math.round(imported - started), loadMs: Math.round(loaded - imported) },
    // One text per model run. The quantized model scales its activations over the whole batch,
    // so a text in a batch gets a slightly different vector (cosine 0.99 measured) than alone,
    // and padding costs as much time as batching saves on the CPU. One at a time, every text
    // gets the same vector wherever it is embedded.
    async embed (texts, kind) {
      const prefix = kind === 'query' ? model.queryPrefix : ''
      const vectors: Float32Array[] = []
      for (const text of texts) vectors.push(...await run([tokenize(prefix + text)]))
      return vectors
    },
    async embedLong (text, maxPieces = MAX_PIECES) {
      const ids = tokenize(text)
      const length = model.maxTokens - 2
      const pieces: number[][] = []
      for (let start = 0; start < Math.max(ids.length, 1) && pieces.length < maxPieces; start += length) {
        pieces.push(ids.slice(start, start + length))
      }
      const vectors: Float32Array[] = []
      for (const piece of pieces) vectors.push(...await run([piece]))
      return meanOf(vectors, model.dimensions)
    }
  }
}

// The API's embedder: loaded on first use and kept for the life of the process (a warm Vercel
// Function reuses it). Null when the model files are missing or ONNX Runtime cannot load: the
// features that need it then say they are unavailable instead of failing.
let shared: Promise<(Embedder & { load: EmbedderLoad }) | null> | undefined
export function sharedEmbedder (): Promise<(Embedder & { load: EmbedderLoad }) | null> {
  shared ??= (async () => {
    try {
      if (!modelFilesPresent(EMBEDDING_MODEL)) {
        console.warn(`Embeddings unavailable: no ${EMBEDDING_MODEL.id} files in ${modelsRoot()}. Run \`pnpm --filter @codehired/api models:fetch\`.`)
        return null
      }
      return await createOnnxEmbedder(EMBEDDING_MODEL)
    } catch (error) {
      console.error('Embeddings unavailable:', error instanceof Error ? error.message : error)
      return null
    }
  })()
  return shared
}

export type EmbedderSource = () => Promise<Embedder | null>
