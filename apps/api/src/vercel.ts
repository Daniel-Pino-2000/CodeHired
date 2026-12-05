import type { IncomingMessage, ServerResponse } from 'node:http'
import { createApp } from './app.js'
import { assertProductionConfig } from './config.js'

// The API as one Vercel Function (`api/index.js` at the repository root re-exports this). The web
// app and the API share one origin: `vercel.json` rewrites `/api/*` to the function, and the
// browser's URL, which the function receives, still starts with `/api`. The API's routes have no
// prefix (`/jobs`, the same as behind Vite's proxy in development), so it is removed here.
// Migrations are not run here: GitHub Actions applies them (see docs/deploy.md).

// Refuses to answer anything when a required production setting is missing
assertProductionConfig()

const app = createApp()

// `/api/jobs?page=2` -> `/jobs?page=2`, `/api` -> `/`. Other URLs are left alone.
export function stripApiPrefix (url: string) {
  const match = /^\/api(?=$|[/?])/.exec(url)
  if (!match) return url
  const rest = url.slice(match[0].length)
  return rest.startsWith('/') ? rest : `/${rest}`
}

export default function handler (req: IncomingMessage, res: ServerResponse) {
  req.url = stripApiPrefix(req.url ?? '/')
  app(req, res)
}
