import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { EmbeddingModel, ModelFile } from './models.js'

// Where the model files live: `apps/api/models/<model name>/`, ignored by git. Found from the
// working directory, which is `apps/api` for `pnpm --filter @codehired/api ...` and the repository
// root in the Vercel Function (`/var/task`); EMBEDDINGS_DIR overrides both.
export function modelsRoot (): string {
  if (process.env.EMBEDDINGS_DIR) return path.resolve(process.env.EMBEDDINGS_DIR)
  const candidates = [path.resolve('models'), path.resolve('apps/api/models')]
  return candidates.find((dir) => existsSync(path.join(dir, '.codehired-models'))) ?? candidates[0]
}

export const modelDir = (model: EmbeddingModel, root = modelsRoot()) => path.join(root, model.id.split('@')[0])

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// Every file of the model is there. Cheap: the content was checked when it was downloaded.
export const modelFilesPresent = (model: EmbeddingModel, root = modelsRoot()) =>
  Object.keys(model.files).every((name) => existsSync(path.join(modelDir(model, root), name)))

// Every file of the model is there with the expected content
export async function hasModelFiles (model: EmbeddingModel, root = modelsRoot()): Promise<boolean> {
  for (const [name, { sha256: expected }] of Object.entries(model.files)) {
    const file = path.join(modelDir(model, root), name)
    if (!existsSync(file)) return false
    if (sha256(await readFile(file)) !== expected) return false
  }
  return true
}

// Downloads the files that are missing or differ, from the pinned revision, and refuses any whose
// SHA-256 is not the one in models.ts. Returns the names downloaded.
export async function fetchModelFiles (
  model: EmbeddingModel,
  { root = modelsRoot(), fetchFn = fetch }: { root?: string, fetchFn?: typeof fetch } = {}
): Promise<ModelFile[]> {
  const dir = modelDir(model, root)
  await mkdir(dir, { recursive: true })
  // Marks the folder modelsRoot() looks for
  await writeFile(path.join(root, '.codehired-models'), 'Model files for the embeddings (#233), from `pnpm models:fetch`\n')

  const fetched: ModelFile[] = []
  for (const [name, { path: repoPath, sha256: expected }] of Object.entries(model.files) as Array<[ModelFile, { path: string, sha256: string }]>) {
    const file = path.join(dir, name)
    if (existsSync(file) && sha256(await readFile(file)) === expected) continue

    const url = `https://huggingface.co/${model.repo}/resolve/${model.revision}/${repoPath}`
    const res = await fetchFn(url)
    if (!res.ok) throw new Error(`Downloading ${url} failed: HTTP ${res.status}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    const actual = sha256(bytes)
    if (actual !== expected) throw new Error(`${url} has SHA-256 ${actual}, expected ${expected}`)

    // Written next to it, then renamed: a cut-off download never looks complete
    await writeFile(`${file}.part`, bytes)
    await rename(`${file}.part`, file)
    fetched.push(name)
  }
  return fetched
}
