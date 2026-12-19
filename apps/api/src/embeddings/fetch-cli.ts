// `pnpm models:fetch`: downloads the embedding model's files (#233) into apps/api/models, from the
// revision pinned in models.ts, and checks each file's SHA-256. Files already there and intact
// are kept, so it is quick to run again. `--all` fetches every model in models.ts (the eval
// compares them).
import { fetchModelFiles, modelDir, modelsRoot } from './files.js'
import { EMBEDDING_MODEL, MODELS } from './models.js'

const models = process.argv.includes('--all') ? Object.values(MODELS) : [EMBEDDING_MODEL]
const root = modelsRoot()

for (const model of models) {
  const fetched = await fetchModelFiles(model, { root })
  console.log(`${model.id}: ${fetched.length > 0 ? `downloaded ${fetched.join(', ')}` : 'already there'} (${modelDir(model, root)})`)
}
