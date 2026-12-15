import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { registerUser } from './support/auth.ts'
import { verificationPath } from './support/mail.ts'

// Email verification (#182): a new account gets a link by email, the banner asks for it until it
// is opened, and the link works once.
test('register, see the banner, open the emailed link, and the banner is gone', async ({ page }) => {
  const { email } = await registerUser(page)

  const banner = page.getByRole('region', { name: 'Email verification' })
  await expect(banner).toContainText('Verify your email')
  await expect(banner).toContainText(email)
  const { violations } = await new AxeBuilder({ page }).include('section[aria-label="Email verification"]').analyze()
  expect(violations.map((violation) => violation.id)).toEqual([])

  const link = await verificationPath(email)
  await page.goto(link)
  await expect(page.getByText('Your email is verified')).toBeVisible()
  // The token leaves the address bar once read
  await expect(page).toHaveURL(/\/verify-email$/)

  await page.getByRole('link', { name: 'Find jobs' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(banner).toHaveCount(0)

  // The same link again: already used, but this user is verified, so it says so
  await page.goto(link)
  await expect(page.getByText('Your email is verified')).toBeVisible()
})

test('a used link offers a new one, and the new link verifies', async ({ page }) => {
  const { email } = await registerUser(page)
  const first = await verificationPath(email)

  await page.getByRole('button', { name: 'Send a new link' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Sent' })).toBeVisible()
  const second = await verificationPath(email)
  expect(second).not.toEqual(first)

  // The new link cancelled the first one
  await page.goto(first)
  await expect(page.getByText("This link isn't valid or was already used.")).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send a new link' })).toBeVisible()

  await page.goto(second)
  await expect(page.getByText('Your email is verified')).toBeVisible()
})
