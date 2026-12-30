import { defineConfig, devices } from '@playwright/test'
import { E2E_DATABASE_URL, E2E_MAIL_DIR_FROM_API, resetE2eDatabase } from './e2e/support/database.ts'

const WEB_URL = 'http://localhost:5173'

// The config is loaded again in every worker, which must not wipe the database under the tests
if (process.env.TEST_WORKER_INDEX === undefined) resetE2eDatabase()

// End-to-end tests drive the real web app and API in a browser. The API gets its own throwaway
// SQLite file (seeded on first start, wiped by global setup), never the development database.
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: WEB_URL,
    trace: 'on-first-retry'
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm dev:api',
      url: 'http://localhost:3000/health',
      // Emails (the verification links, #182) go to a folder the tests read, never to a provider.
      // Every spec shares one IP, so the auth limit of 10 sign-ups per 15 minutes is raised here
      // (#204); the limit itself is tested in the API tests.
      env: { DATABASE_URL: E2E_DATABASE_URL, NODE_ENV: 'development', PORT: '3000', MAIL_OUTBOX_DIR: E2E_MAIL_DIR_FROM_API, AUTH_RATE_LIMIT_MAX: '1000' },
      reuseExistingServer: false
    },
    {
      // The built site, with the headers vercel.json gives it (#361): the dev server can't send them,
      // and one already running on this port would hide what they block. VERCEL builds it as Vercel
      // does, with the agent's pages.
      command: 'pnpm --filter @codehired/web build && pnpm --filter @codehired/web preview --port 5173 --strictPort',
      url: WEB_URL,
      env: { VERCEL: '1' },
      timeout: 120_000,
      reuseExistingServer: false
    }
  ]
})
