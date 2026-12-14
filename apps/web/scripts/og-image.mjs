// Renders scripts/og-image.html to public/og-image.png (1200×630), the image link previews show
// (Open Graph and Twitter cards). Needs Playwright's Chromium: `pnpm test:e2e:install`.
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
  await page.goto(new URL('./og-image.html', import.meta.url).href)
  // The card uses web fonts: wait for them, or the screenshot falls back to system fonts
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: fileURLToPath(new URL('../public/og-image.png', import.meta.url)) })
  console.log('Wrote public/og-image.png')
} finally {
  await browser.close()
}
