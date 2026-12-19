import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// A short window, so a page of results scrolls
test.use({ viewport: { width: 1000, height: 500 } })

const scrollY = (page: Page) => page.evaluate(() => window.scrollY)

// The old results stay on screen while a new search loads, and swapping them moves the scroll (the
// page can get shorter). The count only shows once the results on screen are the loaded ones for
// what the page asks for.
const resultsLoaded = (page: Page) => expect(page.getByText(/\d+ jobs? found/)).toBeVisible()

// Scrolls to the last result and opens it. Returns the search's URL and scroll position.
async function openLastJob (page: Page) {
  await resultsLoaded(page)
  const lastCard = page.getByRole('article').last()
  const link = lastCard.getByRole('link').first()
  await lastCard.scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, 200))
  // Already in view, so the click below doesn't scroll again
  await link.scrollIntoViewIfNeeded()
  await expect.poll(() => scrollY(page)).toBeGreaterThan(300)
  // Waits for the scroll to stop, then for the frame after it, where the position is recorded
  let last = -1
  await expect.poll(async () => {
    const y = await scrollY(page)
    const steady = y === last
    last = y
    return steady
  }).toBe(true)
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const searchUrl = page.url()
  const position = await scrollY(page)

  await link.click()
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
  // The URL changes before the page follows it (the router renders in a transition): the filter's
  // chip shows when it has, and from then on the page is loading the new results
  await expect(page.getByRole('button', { name: /Remove filter: .*Engineer/ })).toBeVisible()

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
