import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// Location and work authorization in the profile and the fit check (#358), without a mouse and on a
// phone. The agent service doesn't run in these tests, so its answer is written here.
const finding = { required: true, deal_breaker: true, after_hire: false }
const RESULT = {
  job_id: 'job-1',
  verdict: 'possible_fit',
  verdict_label: 'Possible fit, if you meet these',
  score: 70,
  reasons: ['Fit score 70/100: Possible fit.'],
  findings: [
    { ...finding, category: 'work_authorization', requirement: 'US citizen or Green Card', quote: 'US citizen or Green Card holder required.', candidate: 'unknown', compared: null, needs: 'work_authorization' },
    { ...finding, category: 'location', requirement: 'Hybrid in Austin, TX', quote: 'Hybrid in our Austin, TX office.', candidate: 'unknown', compared: { source: 'profile', text: 'Dallas, TX (same state, check the commute)' }, needs: null }
  ],
  matched_skills: [],
  missing_skills: [],
  job_level: 'mid',
  wanted_levels: [],
  level_match: 'unknown',
  job_workplace: 'hybrid',
  wanted_workplaces: [],
  workplace_match: 'unknown',
  not_stated: [],
  skills_source: 'profile',
  model: 'scripted',
  prompt_version: '3',
  cached: false,
  checked_at: '2026-12-29T00:00:00+00:00'
}

async function expectAccessible (page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map((node) => node.target.join(' ')) }))).toEqual([])
}

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 740 }]) {
  test(`the fit check leads to the profile field, by keyboard, at ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.route('**/agent/fit-check', (route) => route.fulfill({ json: RESULT }))
    await registerUser(page)
    await page.goto('/search')
    await page.getByRole('article').first().getByRole('link').first().click()

    await page.getByRole('button', { name: 'Am I a good fit?' }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Your profile: Dallas, TX (same state, check the commute)')).toBeVisible()
    await expectAccessible(page)
    expect(await sideways(page)).toBe(0)

    await page.getByRole('link', { name: 'Add your work authorization' }).focus()
    await page.keyboard.press('Enter')

    // Straight to the choices, which start unset; the arrow keys pick one
    const group = page.getByRole('group', { name: 'Work authorization in the US (optional)' })
    const unset = group.getByRole('radio', { name: 'Prefer not to say' })
    await expect(unset).toBeFocused()
    await expect(unset).toBeChecked()
    await page.keyboard.press('ArrowDown')
    await expect(group.getByRole('radio', { name: 'US citizen' })).toBeChecked()
    await expectAccessible(page)
    expect(await sideways(page)).toBe(0)

    await page.keyboard.press('Enter')
    await expect(page.getByText('Profile saved.')).toBeVisible()
    await page.reload()
    await expect(group.getByRole('radio', { name: 'US citizen' })).toBeChecked()

    // A link to the location puts the focus there too
    await page.goto('/profile#location')
    await expect(page.getByRole('textbox', { name: 'Location' })).toBeFocused()

    // And back to no answer
    await group.getByRole('radio', { name: 'US citizen' }).focus()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect(page.getByText('Profile saved.')).toBeVisible()
    await page.reload()
    await expect(unset).toBeChecked()
  })
}
