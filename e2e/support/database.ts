import { mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const E2E_DATABASE_FILE = resolve(import.meta.dirname, '../.tmp/e2e.db')
// Emails the API writes instead of sending them (MAIL_OUTBOX_DIR), such as verification links
export const E2E_MAIL_DIR = resolve(import.meta.dirname, '../.tmp/mail')
// The same folder as the API, which runs from apps/api, sees it
export const E2E_MAIL_DIR_FROM_API = '../../e2e/.tmp/mail'
// The API runs from apps/api, and libSQL doesn't take absolute Windows paths in `file:` URLs
export const E2E_DATABASE_URL = 'file:../../e2e/.tmp/e2e.db'

// Every run starts from an empty database; the API seeds the demo jobs when it starts. Called from
// the config, because Playwright starts the web servers before its global setup runs.
export function resetE2eDatabase () {
  mkdirSync(dirname(E2E_DATABASE_FILE), { recursive: true })
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${E2E_DATABASE_FILE}${suffix}`, { force: true })
  rmSync(E2E_MAIL_DIR, { recursive: true, force: true })
}
