import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The web app calls the API under its own origin (`/api/jobs`), so the session cookie is a
// first-party cookie. In development Vite forwards `/api/*` to the API without the prefix; in
// production the hosting's `/api` rewrite does the same (#21). `/agent/*` goes to the agent service
// (`pnpm dev:agent`) as is, so it gets the same cookie.
const AGENT_TARGET = 'http://localhost:8000'

// The layout asks GET /agent/status on every load (#220). Without the agent running (plain
// `pnpm dev`, the e2e tests) that would log a proxy error each time: answer 404 quietly instead,
// which the web app reads as "on".
async function agentDown () {
  try {
    await fetch(`${AGENT_TARGET}/health`, { signal: AbortSignal.timeout(500) })
    return undefined
  } catch {
    return false as const
  }
}

const apiProxy = {
  '/api': {
    target: 'http://localhost:3000',
    rewrite: (path: string) => path.replace(/^\/api/, '')
  },
  // Before '/agent/': the first match wins
  '/agent/status': {
    target: AGENT_TARGET,
    bypass: agentDown
  },
  '/agent/': {
    target: AGENT_TARGET
  }
}

// On Vercel the agent is hosted under this same origin (`/agent/*`, #127; docs/deploy.md), so the
// "Am I a good fit?" check and the assistant are shown. Elsewhere (Docker, a plain `vite build`)
// they stay hidden unless VITE_AGENT_URL names the agent's origin. `VERCEL` is set on Vercel's
// build machines (https://vercel.com/docs/environment-variables/system-environment-variables).
if (process.env.VERCEL && process.env.VITE_AGENT_URL === undefined) process.env.VITE_AGENT_URL = ''

// The headers Vercel sends with every page (#361), so `vite preview`, which the end-to-end tests run
// on, blocks what production would. Read only then: the Docker build has no vercel.json. The dev
// server goes without them, because Vite's hot reload needs inline scripts and styles. A policy
// that is report-only in production is enforced here, so the tests show what it would break.
function vercelHeaders () {
  const { headers }: { headers: { source: string, headers: { key: string, value: string }[] }[] } =
    JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'))
  return Object.fromEntries(
    headers.filter(({ source }) => source === '/(.*)').flatMap((rule) => rule.headers.map(({ key, value }) => [key.replace(/-Report-Only$/, ''), value]))
  )
}

// https://vite.dev/config/
export default defineConfig(({ isPreview }) => ({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: apiProxy
  },
  preview: {
    proxy: apiProxy,
    headers: isPreview ? vercelHeaders() : undefined
  }
}))
