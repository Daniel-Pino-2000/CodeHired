import { expect, test } from '@playwright/test'
import { registerUser } from './support/auth.ts'

// The header fits a phone screen (#383). Signed out it holds the most: the logo, "Menu" and "Sign in".
const PATHS = ['/', '/search', '/login', '/sources', '/privacy']

// Until the web fonts arrive, or when they never do, the text has the device's own font (#400). These two
// are the widest common ones, with the same letter widths: DejaVu Sans on Linux, Verdana on Windows and macOS.
const WIDE_FONT = "'DejaVu Sans', Verdana"

for (const width of [320, 360, 375]) {
  for (const signedIn of [false, true]) {
    for (const webFonts of [true, false]) {
      test(`the header fits a ${width} px screen signed ${signedIn ? 'in' : 'out'}${webFonts ? '' : ', without the web fonts'}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 740 })
        if (!webFonts) await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) => route.abort())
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

          if (!webFonts) {
            await page.evaluate((font) => {
              for (const name of ['--font-heading', '--font-sans']) document.documentElement.style.setProperty(name, font)
            }, WIDE_FONT)
          }

          // Measured in one go, once no font is on its way: one that arrives between two measurements moves them
          const { boxes, sideways, wordmark } = await header.evaluate(async (element) => {
            await document.fonts.ready
            const box = (target: Element) => {
              const { left, right, top, bottom } = target.getBoundingClientRect()
              return { left, right, top, bottom }
            }
            const logo = element.querySelector('a')!
            const wordmark = box(logo.querySelector('span')!)
            return {
              // The menu's links are between "Menu" and the last control, and hidden
              boxes: [...element.querySelectorAll('a, button')].filter((control) => control.checkVisibility()).map(box),
              sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              wordmark: {
                shown: wordmark.top < box(logo).bottom,
                webFont: [...document.fonts].some((font) => font.family.includes('Bricolage Grotesque') && font.status === 'loaded')
              }
            }
          })
          expect(boxes).toHaveLength(controls.length)

          // Inside the page's margins, with a gap between each
          const MARGIN = 20
          const GAP = 4
          let previousRight = MARGIN - GAP
          for (const box of boxes) {
            expect.soft(box.left, `${path}: clear of the one before it`).toBeGreaterThanOrEqual(previousRight + GAP)
            previousRight = box.right
          }
          expect.soft(previousRight, `${path}: ends inside the margin`).toBeLessThanOrEqual(width - MARGIN + 0.5)
          expect.soft(sideways, `${path}: scrolls sideways`).toBe(0)

          // The name makes room for a wide font only: in its own font it always shows
          if (wordmark.webFont) expect.soft(wordmark.shown, `${path}: shows the name`).toBe(true)
        }
      })
    }
  }
}
