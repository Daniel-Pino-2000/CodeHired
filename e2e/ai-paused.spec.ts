import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// The pause switch for the AI features (#220). The agent service doesn't run in these tests: its
// GET /agent/status is answered here, as the agent answers it while `AI_FEATURES=paused`.
const NOTICE = 'The AI assistant is paused while we test a new version. Everything else works as usual. It should be back by December 20.'
const PAUSED = { ai_paused: true, message: NOTICE, back_by: 'December 20' }

// Every agent request but the status: none may be sent while paused
async function watchAgent (page: Page, status: (signedIn: boolean) => object) {
  const sent: string[] = []
  await page.route('**/agent/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/agent/status') {
      const signedIn = /codehired_session=/.test(route.request().headers().cookie ?? '')
      return await route.fulfill({ json: status(signedIn) })
    }
    sent.push(url.pathname)
    await route.fulfill({ status: 503, json: { detail: NOTICE, code: 'ai_paused' } })
  })
  return sent
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' })

test('paused, a visitor sees the notice instead of the assistant, the fit check and tailoring', async ({ page }) => {
  const sent = await watchAgent(page, () => PAUSED)
  await registerUser(page)

  // The nav still links the page, so links don't break; the page says why there's no chat
  await nav(page).getByRole('link', { name: 'Assistant' }).click()
  await expect(page).toHaveURL(/\/assistant$/)
  await expect(page.getByText(NOTICE)).toBeVisible()
  await expect(page.getByLabel('Message to the assistant')).toHaveCount(0)
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  expect(violations.map((violation) => violation.id)).toEqual([])

  // A job page: one notice in place of the three AI features; the rest of the page as usual
  await page.goto('/search')
  await page.getByRole('searchbox', { name: 'Search jobs' }).fill('Frontend Engineer')
  await page.getByRole('article').filter({ hasText: 'Lumen Labs' }).getByRole('link', { name: 'Frontend Engineer (React)' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Frontend Engineer (React)' })).toBeVisible()
  await expect(page.getByText(NOTICE)).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Am I a good fit?' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Ask the assistant about this job/ })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Tailor my application' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Track this application' })).toBeVisible()

  expect(sent).toEqual([])
})

test('paused, an allowlisted user gets the assistant back once signed in', async ({ page }) => {
  // The agent answers by user id: paused signed out, on for this account
  await watchAgent(page, (signedIn) => signedIn ? { ai_paused: false, message: null, back_by: null } : PAUSED)
  const { email } = await registerUser(page)
  await page.getByRole('button', { name: /account menu/ }).click()
  await page.getByRole('button', { name: 'Log out' }).click()

  await nav(page).getByRole('link', { name: 'Assistant' }).click()
  await expect(page.getByText(NOTICE)).toBeVisible()

  await page.goto('/login?next=/assistant')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill('correct-horse-battery')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/assistant$/)
  await expect(page.getByLabel('Message to the assistant')).toBeVisible()
  await expect(page.getByText(NOTICE)).toHaveCount(0)
})
