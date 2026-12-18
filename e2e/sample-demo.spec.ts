import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import sample from '../apps/web/src/sample/sample-demo.json' with { type: 'json' }

// The sample demo (#230): saved results, shown signed out while the AI features are paused. The
// agent service doesn't run in these tests: its GET /agent/status answers "paused" here, and any
// other agent request is recorded, and must not happen.
const NOTICE = 'The AI assistant is paused while we test a new version. Everything else works as usual.'
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

async function pausedAgent (page: Page) {
  const sent: string[] = []
  await page.route('**/agent/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/agent/status') return await route.fulfill({ json: { ai_paused: true, message: NOTICE, back_by: null } })
    sent.push(url.pathname)
    await route.fulfill({ status: 503, json: { detail: NOTICE, code: 'ai_paused' } })
  })
  return sent
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`signed out and paused, the home page leads to the sample demo (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    const sent = await pausedAgent(page)

    await page.goto('/')
    await page.getByRole('link', { name: 'See the AI agent on a sample resume' }).click()
    await expect(page).toHaveURL(/\/demo$/)
    await expect(page.getByRole('heading', { level: 1, name: 'See the AI agent on a sample resume' })).toBeVisible()
    await expect(page.getByRole('note')).toContainText(`${sample.model} on Groq`)

    // Every step, from the saved run
    await expect(page.getByText(sample.job.title, { exact: true })).toBeVisible()
    await expect(page.getByText(sample.fitCheck.verdict_label, { exact: true })).toBeVisible()
    const questions = page.getByRole('region', { name: /Gap questions/ })
    await expect(questions.getByRole('listitem')).toHaveCount(sample.questions.length)
    await expect(page.getByText(sample.tailoring.cover_letter[0]!.text)).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Your tailored resume' })).toBeVisible()
    await expect(page.getByText('Loading your resume…')).toHaveCount(0)

    // The sources of a paragraph open in place
    const sources = page.locator('details').filter({ hasText: /^From your/ }).first()
    await sources.locator('summary').click()
    await expect(sources.getByRole('listitem').first()).toBeVisible()

    const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
    expect(violations.map((violation) => violation.id)).toEqual([])
    expect(sent).toEqual([])
  })
}

test('paused, a job page links the sample demo from its notice', async ({ page }) => {
  await pausedAgent(page)
  await page.goto('/search')
  await page.getByRole('article').first().getByRole('link').first().click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.getByRole('link', { name: 'See it on a sample resume' }).click()
  await expect(page).toHaveURL(/\/demo$/)
})
