// The sentence-embedding models CodeHired can run itself (#233): small open models, quantized to
// 8 bits (ONNX), 384 numbers per text, run on the CPU with ONNX Runtime. No account, no API key,
// nothing paid. The files are downloaded from Hugging Face at one pinned revision and checked
// against their SHA-256, so the Ingest workflow, the Vercel Function and a laptop all run the
// exact same model, and every stored vector names it (`EmbeddingModel.id`).
//
// EMBEDDING_MODEL is the one in use. It was chosen by the matching eval (docs/agent_eval.md,
// "Embeddings and semantic matching"). Changing it changes every vector's `model`, so the next
// `pnpm embed` embeds every job again, and resume vectors are made again on their next use.

export interface EmbeddingModel {
  // Stored with every vector: the model's name, its revision and the quantization
  id: string
  // Hugging Face repository and the commit the files are pinned to
  repo: string
  revision: string
  dimensions: number
  // How one vector is made from the token vectors: the mean of all of them, or the first ([CLS])
  pooling: 'mean' | 'cls'
  // Put before a search query (not before a job or a resume), as the model's authors advise
  queryPrefix: string
  // The longest input in tokens, [CLS] and [SEP] included. Longer text is cut (jobs) or read in
  // pieces (resumes).
  maxTokens: number
  // File name -> its path in the repository and SHA-256
  files: Record<ModelFile, { path: string, sha256: string }>
}

export type ModelFile = 'model.onnx' | 'tokenizer.json' | 'tokenizer_config.json'

export const MODELS = {
  'all-MiniLM-L6-v2': {
    id: 'all-MiniLM-L6-v2@751bff3/q8',
    repo: 'Xenova/all-MiniLM-L6-v2',
    revision: '751bff37182d3f1213fa05d7196b954e230abad9',
    dimensions: 384,
    pooling: 'mean',
    queryPrefix: '',
    maxTokens: 256,
    files: {
      'model.onnx': { path: 'onnx/model_quantized.onnx', sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1' },
      'tokenizer.json': { path: 'tokenizer.json', sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0' },
      'tokenizer_config.json': { path: 'tokenizer_config.json', sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' }
    }
  },
  'bge-small-en-v1.5': {
    id: 'bge-small-en-v1.5@ea104da/q8',
    repo: 'Xenova/bge-small-en-v1.5',
    revision: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
    dimensions: 384,
    pooling: 'cls',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    maxTokens: 256,
    files: {
      'model.onnx': { path: 'onnx/model_quantized.onnx', sha256: '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4' },
      'tokenizer.json': { path: 'tokenizer.json', sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66' },
      'tokenizer_config.json': { path: 'tokenizer_config.json', sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' }
    }
  }
} as const satisfies Record<string, EmbeddingModel>

export type ModelName = keyof typeof MODELS

export const EMBEDDING_MODEL_NAME: ModelName = 'all-MiniLM-L6-v2'
export const EMBEDDING_MODEL: EmbeddingModel = MODELS[EMBEDDING_MODEL_NAME]

// The column type of migration 027: change both together
export const EMBEDDING_DIMENSIONS = 384
