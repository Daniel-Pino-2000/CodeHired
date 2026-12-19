import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// The assistant's place in the app (#184): a link in the main nav for everyone, a preview for
// signed-out visitors, and a conversation that stays while you look at jobs. The agent service
// doesn't run in these tests: its streamed chat endpoint (#235) is answered here, as server-sent
// events.
const ANSWER = 'Backend Engineer at Acme looks like a good fit.'

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

async function answerChats (page: Page, answer = ANSWER) {
  const requests: string[] = []
  await page.route('**/agent/chat/stream', async (route) => {
    requests.push(route.request().postData() ?? '')
    const reply = { answer, stop_reason: 'answer', pending_actions: [], tool_calls: [], trajectory_id: 't1', steps: 1, chats_left_today: 4 }
    await route.fulfill({
      contentType: 'text/event-stream',
      body: frame('start', { chats_left_today: 4 }) + frame('text', { text: answer }) + frame('done', reply)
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

// #193: the model answers in Markdown, shown as a safe subset; HTML in it stays text
test('an answer in Markdown shows bold labels, bullets and links, and HTML stays text', async ({ page }) => {
  await answerChats(page, [
    '**Fit:** 0 / 100 – not a good match.',
    '',
    '**Why:**',
    '- **Level mismatch:** the role asks for a senior developer.',
    '- **Technologies:** <img src=x onerror="window.injected=1"> it uses Go.',
    '',
    'Try [a new search](/search) or [x](javascript:window.injected=1).'
  ].join('\n'))
  await registerUser(page)
  await nav(page).getByRole('link', { name: 'Assistant' }).click()
  await page.getByLabel('Message to the assistant').fill('Is **this** a good fit?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()

  const answer = page.getByRole('listitem').filter({ hasText: 'Fit:' }).last()
  await expect(answer.locator('strong', { hasText: 'Fit:' })).toBeVisible()
  await expect(answer.locator('ul > li')).toHaveCount(2)
  await expect(answer).not.toContainText('**')
  await expect(answer).toContainText('<img src=x onerror="window.injected=1">')
  await expect(answer.locator('img')).toHaveCount(0)
  await expect(answer.getByRole('link', { name: 'x', exact: true })).toHaveCount(0)
  // The user's words stay as typed
  await expect(page.getByText('Is **this** a good fit?')).toBeVisible()
  await expectNoViolations(page)

  // A page of the site opens in the same tab, and the conversation is there on the way back
  await answer.getByRole('link', { name: 'a new search' }).click()
  await expect(page).toHaveURL(/\/search$/)
  await page.goBack()
  await expect(page.getByText('Is **this** a good fit?')).toBeVisible()
  expect(await page.evaluate(() => (window as { injected?: number }).injected)).toBeUndefined()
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
