/// <reference types="vite/client" />

interface ImportMetaEnv {
  // The API's URL when it isn't served under /api on the web app's own origin
  readonly VITE_API_URL?: string
  // The agent service's origin ('' for this one); unset, the agent's features are shown in development
  // and on Vercel only (vite.config.ts)
  readonly VITE_AGENT_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
