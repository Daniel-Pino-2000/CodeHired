import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// Runs axe on the main pages, in the light and the dark theme. Any WCAG 2.2 A/AA violation fails
// the test, and the report lists the rule and the offending elements.
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']

async function expectNoViolations (page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()
  const summary = violations.map((violation) => ({
    rule: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.map((node) => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`)
  }))
  expect(summary).toEqual([])
}

async function openFirstJob (page: Page) {
  await page.goto('/search')
  const firstJob = page.getByRole('article').first().getByRole('link').first()
  await firstJob.click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`axe, ${colorScheme} theme`, () => {
    test.use({ colorScheme })

    test('home', async ({ page }) => {
      await page.goto('/')
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expectNoViolations(page)
    })

    test('search', async ({ page }) => {
      await page.goto('/search')
      await expect(page.getByRole('article').first()).toBeVisible()
      await expectNoViolations(page)
    })

    test('job detail', async ({ page }) => {
      await openFirstJob(page)
      await expectNoViolations(page)
    })

    test('sign in and register', async ({ page }) => {
      await page.goto('/login')
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expectNoViolations(page)

      await page.goto('/register')
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expectNoViolations(page)
    })

    test('signed-in pages and the user menu', async ({ page }) => {
      await registerUser(page)

      for (const path of ['/profile', '/saved', '/applications', '/account', '/assistant']) {
        await page.goto(path)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await expectNoViolations(page)
      }

      await page.getByRole('button', { name: /account menu/ }).click()
      await expect(page.locator('#user-menu')).toBeVisible()
      await expectNoViolations(page)
    })
  })
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 740 } })

  test('the menu button opens and closes the main navigation', async ({ page }) => {
    await page.goto('/')
    const nav = page.getByRole('navigation', { name: 'Main' })
    const toggle = page.getByRole('button', { name: 'Menu' })

    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(nav.getByRole('link', { name: 'Jobs' })).toBeHidden()

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expectNoViolations(page)

    await nav.getByRole('link', { name: 'Jobs' }).click()
    await expect(page).toHaveURL(/\/search/)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await toggle.click()
    await page.keyboard.press('Escape')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle).toBeFocused()
  })
})

test.describe('keyboard', () => {
  test('"Skip to content" is the first stop and moves focus to the main content', async ({ page }) => {
    await page.goto('/search')
    await expect(page.getByRole('searchbox', { name: 'Search jobs' })).toBeVisible()
    await page.keyboard.press('Tab')
    const skipLink = page.getByRole('link', { name: 'Skip to content' })
    await expect(skipLink).toBeFocused()
    await expect(skipLink).toBeVisible()

    await page.keyboard.press('Enter')
    await expect(page.locator('main')).toBeFocused()

    // The next Tab lands inside the page, not back in the header
    await page.keyboard.press('Tab')
    const insideMain = await page.evaluate(() => document.querySelector('main')?.contains(document.activeElement))
    expect(insideMain).toBe(true)
  })

  test('search, open a job and save it without a mouse', async ({ page }) => {
    await registerUser(page)
    await page.goto('/search')

    await page.getByRole('searchbox', { name: 'Search jobs' }).focus()
    await page.keyboard.type('Frontend Engineer')
    const jobLink = page.getByRole('link', { name: 'Frontend Engineer (React)' })
    await expect(jobLink).toBeVisible()

    await jobLink.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: 'Frontend Engineer (React)' })).toBeVisible()

    const track = page.getByRole('button', { name: 'Track this application' })
    await track.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText('You applied on')).toBeVisible()
  })
})
