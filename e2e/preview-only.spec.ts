import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// A job whose source shares only a preview (#359), without a mouse and on a phone. The seeded jobs
// are whole, so the job's answer is turned into a preview here, and the pasted text is kept here.
const POSTING = 'You need three years of Python and Kafka in production. '.repeat(4).trim()

async function servePreview (page: Page) {
  let posting: { text: string, updatedAt: string } | null = null
  await page.route(/\/api\/jobs\/[^/?]+$/, async (route) => {
    const response = await route.fetch()
    const job = await response.json()
    const source = { id: 'adzuna', name: 'Adzuna', publisher: null, url: 'https://jobs.example.com/a', credit: null }
    await route.fulfill({ response, json: { ...job, source, description: 'Join our growing team…', descriptionHtml: null, descriptionIsSnippet: true, previewOnly: true } })
  })
  await page.route('**/api/me/postings/*', async (route) => {
    const method = route.request().method()
    if (method === 'PUT') posting = { text: route.request().postDataJSON().text, updatedAt: '2026-12-29T12:00:00Z' }
    if (method === 'DELETE') {
      posting = null
      return route.fulfill({ status: 204 })
    }
    await route.fulfill({ json: { posting } })
  })
}

async function expectUsable (page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map((node) => node.target.join(' ')) }))).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 740 }]) {
  test(`the full posting is pasted, edited and removed by keyboard at ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await servePreview(page)
    await registerUser(page)
    await page.goto('/search')
    await page.getByRole('article').first().getByRole('link').first().click()

    await expect(page.getByRole('heading', { name: 'Only a short preview here' })).toBeVisible()
    const box = page.getByRole('textbox', { name: "Paste the description from the employer's own posting" })
    await expect(page.getByRole('link', { name: 'Open the original posting ↗' })).toHaveAttribute('href', 'https://jobs.example.com/a')
    await expectUsable(page)

    await box.fill(POSTING)
    await box.press('Tab')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'Using the posting you pasted' })).toBeFocused()
    await expectUsable(page)

    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    await expect(box).toBeFocused()
    await expect(box).toHaveValue(POSTING)
    await page.getByRole('button', { name: 'Cancel' }).press('Enter')

    await page.getByRole('button', { name: 'Remove it' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'Only a short preview here' })).toBeFocused()
    await expect(box).toHaveValue('')
  })
}
