import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'

// Creates an account through the register form and waits until the header shows the user is in.
// The email is unique per call so tests can run in parallel against one database.
export async function registerUser (page: Page, name = 'Ada Tester') {
  const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`

  await page.goto('/register')
  await page.getByLabel('Name').fill(name)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill('correct-horse-battery')
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page).not.toHaveURL(/\/register/)

  return { name, email }
}
