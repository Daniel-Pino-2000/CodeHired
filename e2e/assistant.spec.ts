import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// The assistant's place in the app (#184): a link in the main nav for everyone, a preview for
// signed-out visitors, and a conversation that stays while you look at jobs. The agent service
// doesn't run in these tests: its chat endpoint is answered here.
const ANSWER = 'Backend Engineer at Acme looks like a good fit.'

async function answerChats (page: Page) {
  const requests: string[] = []
  await page.route('**/agent/chat', async (route) => {
    requests.push(route.request().postData() ?? '')
    await route.fulfill({
      json: { answer: ANSWER, stop_reason: 'answer', pending_actions: [], tool_calls: [], trajectory_id: 't1', steps: 1, chats_left_today: 4 }
    })
  })
  return requests
}

async function expectNoViolations (page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  expect(violations.map((violation) => violation.id)).toEqual([])
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' })

test('signed out, the nav links a preview whose "Sign in to try it" comes back to it', async ({ page }) => {
  const { email } = await registerUser(page)
  await page.getByRole('button', { name: /account menu/ }).click()
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible()

  await nav(page).getByRole('link', { name: 'Assistant' }).click()
  await expect(page).toHaveURL(/\/assistant$/)
  await expect(nav(page).getByRole('link', { name: 'Assistant' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByText('5 messages a day')).toBeVisible()
  await expect(page.getByLabel('Message to the assistant')).toHaveCount(0)
  await expectNoViolations(page)

  await page.getByRole('link', { name: 'Sign in to try it' }).click()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill('correct-horse-battery')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/assistant$/)
  await expect(page.getByLabel('Message to the assistant')).toBeVisible()
})

test('signed in, the conversation survives a visit to a job, and logging out clears it', async ({ page }) => {
  const requests = await answerChats(page)
  await registerUser(page)

  // The account menu no longer lists it: it's in the main nav
  await page.getByRole('button', { name: /account menu/ }).click()
  await expect(page.locator('#user-menu')).toBeVisible()
  await expect(page.locator('#user-menu').getByRole('link', { name: /assistant/i })).toHaveCount(0)
  await page.keyboard.press('Escape')

  await nav(page).getByRole('link', { name: 'Assistant' }).click()
  await page.getByLabel('Message to the assistant').fill('Any remote backend jobs?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(ANSWER)).toBeVisible()
  await expectNoViolations(page)

  // To a job, and "Ask the assistant about this job" only fills in a draft
  await nav(page).getByRole('link', { name: 'Jobs' }).click()
  await page.getByRole('article').first().getByRole('link').first().click()
  await page.getByRole('link', { name: /Ask the assistant about this job/ }).click()
  await expect(page).toHaveURL(/\/assistant\?job=/)
  await expect(page.getByLabel('Message to the assistant')).toHaveValue(/Is this job a good fit for me/)
  await expect(page.getByText('Any remote backend jobs?')).toBeVisible()
  await expect(page.getByText(ANSWER)).toBeVisible()
  expect(requests).toHaveLength(1)

  await page.getByRole('button', { name: /account menu/ }).click()
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('codehired:assistant'))).toBeNull()
})

// #192: a page load whose GET /auth/me fails (or is cut off by a quick Back) used to delete it
test('the conversation survives a page load whose GET /auth/me fails', async ({ page }) => {
  await answerChats(page)
  await registerUser(page)
  await nav(page).getByRole('link', { name: 'Assistant' }).click()
  await page.getByLabel('Message to the assistant').fill('Any remote backend jobs?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(ANSWER)).toBeVisible()

  await page.route('**/auth/me', (route) => route.abort())
  await page.goto('/search')
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('codehired:assistant'))).not.toBeNull()

  await page.unroute('**/auth/me')
  await page.goto('/assistant')
  await expect(page.getByText('Any remote backend jobs?')).toBeVisible()
  await expect(page.getByText(ANSWER)).toBeVisible()
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 740 } })

  test('"Assistant" is in the Menu', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Menu' }).click()
    await nav(page).getByRole('link', { name: 'Assistant' }).click()
    await expect(page).toHaveURL(/\/assistant$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Job search assistant' })).toBeVisible()
  })
})
