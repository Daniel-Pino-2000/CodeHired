import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// A short window, so a page of results scrolls
test.use({ viewport: { width: 1000, height: 500 } })

const scrollY = (page: Page) => page.evaluate(() => window.scrollY)

// Scrolls to the last result and opens it. Returns the search's URL and scroll position.
async function openLastJob (page: Page) {
  const lastCard = page.getByRole('article').last()
  await lastCard.scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, 200))
  await expect.poll(() => scrollY(page)).toBeGreaterThan(300)
  // Lets the position be recorded (it's saved on the next frame after a scroll)
  await page.waitForTimeout(100)
  const searchUrl = page.url()
  const position = await scrollY(page)

  await lastCard.getByRole('link').first().click()
  await expect(page).toHaveURL(/\/jobs\//)
  // The URL changes before the job's page replaces the search: wait for the page itself
  await expect(page.getByRole('link', { name: '← Back to jobs' })).toBeVisible()
  // A new page starts at the top
  expect(await scrollY(page)).toBe(0)

  return { searchUrl, position }
}

async function expectBackAt (page: Page, searchUrl: string, position: number) {
  await expect(page).toHaveURL(searchUrl)
  await expect(page.getByRole('article').first()).toBeVisible()
  await expect.poll(() => scrollY(page)).toBeGreaterThan(position - 5)
  expect(await scrollY(page)).toBeLessThan(position + 5)
}

test('"Back to jobs" and the browser\'s Back return to the same search and scroll position', async ({ page }) => {
  await page.goto('/search?workplace=remote')
  await page.getByRole('searchbox', { name: 'Search jobs' }).fill('Engineer')
  await expect(page).toHaveURL(/text=Engineer/)
  await expect(page).toHaveURL(/workplace=remote/)

  let { searchUrl, position } = await openLastJob(page)
  await page.getByRole('link', { name: '← Back to jobs' }).click()
  await expectBackAt(page, searchUrl, position);

  ({ searchUrl, position } = await openLastJob(page))
  await page.goBack()
  await expectBackAt(page, searchUrl, position)
  await expect(page.getByRole('searchbox', { name: 'Search jobs' })).toHaveValue('Engineer')
})

test('the page of results is kept, and "Jobs" in the header brings the last search back', async ({ page }) => {
  await page.goto('/search?sort=salary_desc&page=2')
  await expect(page.getByRole('article').first()).toBeVisible()

  const { searchUrl, position } = await openLastJob(page)
  await page.getByRole('link', { name: '← Back to jobs' }).click()
  await expectBackAt(page, searchUrl, position)

  await page.getByRole('link', { name: 'Home', exact: true }).click()
  await page.getByRole('link', { name: 'Jobs', exact: true }).click()
  await expect(page).toHaveURL(searchUrl)
})
