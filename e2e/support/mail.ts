import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { E2E_MAIL_DIR } from './database.ts'

interface OutboxMessage {
  to: string
  subject: string
  text: string
}

// The newest email the API wrote to the outbox for `to`, once it is there
export async function lastEmailTo (to: string): Promise<OutboxMessage> {
  let found: OutboxMessage | undefined
  await expect.poll(async () => {
    const files = (await readdir(E2E_MAIL_DIR).catch(() => [] as string[])).sort()
    const messages = await Promise.all(files.map(async (file) => JSON.parse(await readFile(join(E2E_MAIL_DIR, file), 'utf8')) as OutboxMessage))
    found = messages.filter((message) => message.to === to).at(-1)
    return found !== undefined
  }, { message: `an email to ${to}` }).toBe(true)
  return found!
}

// The verification link in that email, as a path on the web app
export async function verificationPath (to: string): Promise<string> {
  const { text } = await lastEmailTo(to)
  const path = text.match(/https?:\/\/[^/\s]+(\/verify-email\?token=[\w%-]+)/)?.[1]
  expect(path, 'the email holds a verification link').toBeDefined()
  return path!
}
