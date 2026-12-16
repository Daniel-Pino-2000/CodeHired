import { expect, test } from '@playwright/test'
import { registerUser } from './support/auth.ts'

test('search for a job, open it, track the application and find it in /applications', async ({ page }) => {
  await registerUser(page)

  await page.goto('/search')
  await page.getByRole('searchbox', { name: 'Search jobs' }).fill('Frontend Engineer')
  const card = page.getByRole('article').filter({ hasText: 'Lumen Labs' })
  await expect(card).toBeVisible()

  await card.getByRole('link', { name: 'Frontend Engineer (React)' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Frontend Engineer (React)' })).toBeVisible()

  await page.getByRole('button', { name: 'Track this application' }).click()
  await expect(page.getByText('You applied on')).toBeVisible()

  await page.getByRole('link', { name: 'See your applications' }).click()
  await expect(page).toHaveURL(/\/applications/)
  await expect(page.getByRole('heading', { level: 1, name: 'Applications' })).toBeVisible()
  // Exact: the card's "Tailor my application for Frontend Engineer (React)" link names it too (#135)
  await expect(page.getByRole('link', { name: 'Frontend Engineer (React)', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /^Tailor my application ?for Frontend Engineer \(React\)$/ })).toBeVisible()
  await expect(page.getByText('Lumen Labs').first()).toBeVisible()
})
