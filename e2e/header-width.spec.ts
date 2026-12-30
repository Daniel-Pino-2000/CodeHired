import { expect, test } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// The header fits a phone screen (#383). Signed out it holds the most: the logo, "Menu" and "Sign in".
const PATHS = ['/', '/search', '/login', '/sources', '/privacy']

for (const width of [320, 360, 375]) {
  for (const signedIn of [false, true]) {
    test(`the header fits a ${width} px screen signed ${signedIn ? 'in' : 'out'}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 740 })
      if (signedIn) await registerUser(page)

      for (const path of PATHS.filter((path) => !signedIn || path !== '/login')) {
        await page.goto(path)
        const header = page.getByRole('banner')
        const controls = [
          header.getByRole('link', { name: 'CodeHired home' }),
          header.getByRole('button', { name: 'Menu', exact: true }),
          signedIn ? header.getByRole('button', { name: /account menu/ }) : header.getByRole('link', { name: 'Sign in' })
        ]

        // All of them first: "Menu" moves when the last one arrives
        for (const control of controls) await expect(control).toBeVisible()

        // Inside the page's margins, with a gap between each
        const MARGIN = 20
        const GAP = 4
        let previousRight = MARGIN - GAP
        for (const control of controls) {
          const box = (await control.boundingBox())!
          expect.soft(box.x, `${path}: clear of the one before it`).toBeGreaterThanOrEqual(previousRight + GAP)
          previousRight = box.x + box.width
        }
        expect.soft(previousRight, `${path}: ends inside the margin`).toBeLessThanOrEqual(width - MARGIN + 0.5)

        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        expect.soft(sideways, `${path}: scrolls sideways`).toBe(0)
      }
    })
  }
}
