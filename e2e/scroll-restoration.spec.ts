import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// A short window, so the pages scroll
test.use({ viewport: { width: 1000, height: 500 } })

const scrollY = (page: Page) => page.evaluate(() => window.scrollY)

async function openSearchScrolled (page: Page) {
  await page.goto('/search')
  await expect(page.getByRole('article').first()).toBeVisible()
  await page.getByRole('article').last().scrollIntoViewIfNeeded()
  await expect.poll(() => scrollY(page)).toBeGreaterThan(300)
  // Lets the position be recorded (it's saved on the next frame after a scroll)
  await page.waitForTimeout(100)
  return await scrollY(page)
}

// #190: every fresh load gets the same history key, so the next one used to open scrolled
test('loading another URL in the same tab starts at the top', async ({ page }) => {
  await openSearchScrolled(page)

  await page.goto('/search?workplace=remote')
  await expect(page.getByRole('article').first()).toBeVisible()
  // Gives a wrong restore the time to happen
  await page.waitForTimeout(300)
  expect(await scrollY(page)).toBe(0)
})

test('a reload keeps the page where it was', async ({ page }) => {
  const position = await openSearchScrolled(page)

  await page.reload()
  await expect(page.getByRole('article').first()).toBeVisible()
  await expect.poll(() => scrollY(page)).toBeGreaterThan(position - 5)
  expect(await scrollY(page)).toBeLessThan(position + 5)
})
