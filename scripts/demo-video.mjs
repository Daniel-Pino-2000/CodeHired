// Records the sample demo (#230) as the README's GIF: `pnpm demo:video`.
//
// Playwright opens the home page, follows "See the AI agent on a sample resume" and walks through
// /demo (fit check, gap questions, cover letter, tailored resume) for about 75 seconds, taking a
// frame at each step and several while it scrolls. The frames become docs/img/sample-demo.gif,
// in JavaScript (gifenc), so no ffmpeg is needed. Identical frames in a row are merged into one
// longer frame, which keeps the file small.
//
// Options: --url (default http://localhost:5173: run `pnpm dev:web` first; or the live site,
// https://codehired.vercel.app), --out (default docs/img/sample-demo.gif). Needs Playwright's
// Chromium: `pnpm test:e2e:install`. The page calls no model, so recording spends nothing.
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import gifenc from 'gifenc'
import pngjs from 'pngjs'

// Both are CommonJS
const { GIFEncoder, applyPalette, quantize } = gifenc
const { PNG } = pngjs

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5173' },
    out: { type: 'string', default: 'docs/img/sample-demo.gif' }
  }
})

const VIEWPORT = { width: 1000, height: 640 }
// Frames per scroll, and how long a scroll takes
const SCROLL_FRAMES = 6
const SCROLL_MS = 700

const frames = []

const browser = await chromium.launch()
try {
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light', reducedMotion: 'reduce' })
  const page = await context.newPage()

  // One frame shown for `ms`
  async function hold (ms) {
    const png = PNG.sync.read(await page.screenshot({ type: 'png' }))
    const last = frames.at(-1)
    if (last && Buffer.compare(last.data, png.data) === 0) last.delay += ms
    else frames.push({ data: png.data, width: png.width, height: png.height, delay: ms })
  }

  // Scrolls so that `y` is at the top, in a few frames
  async function scrollTo (y) {
    const from = await page.evaluate(() => window.scrollY)
    const to = await page.evaluate((target) => Math.min(target, document.documentElement.scrollHeight - window.innerHeight), y)
    for (let step = 1; step <= SCROLL_FRAMES; step++) {
      const eased = 1 - (1 - step / SCROLL_FRAMES) ** 2
      await page.evaluate((top) => window.scrollTo(0, top), Math.round(from + (to - from) * eased))
      await hold(SCROLL_MS / SCROLL_FRAMES)
    }
  }

  // Scrolls an element to the top of the page, under the sticky header
  async function show (locator, ms, offset = 84) {
    const y = await locator.evaluate((element, gap) => element.getBoundingClientRect().top + window.scrollY - gap, offset)
    await scrollTo(y)
    await hold(ms)
  }

  // Scrolls down by `by` pixels and holds
  async function down (by, ms) {
    await scrollTo(await page.evaluate(() => window.scrollY) + by)
    await hold(ms)
  }

  await page.goto(values.url)
  await page.evaluate(() => document.fonts.ready)
  const link = page.getByRole('link', { name: 'See the AI agent on a sample resume' })
  await link.waitFor()
  await hold(2500)
  await link.focus()
  await hold(1500)

  await link.click()
  await page.getByRole('heading', { level: 1, name: 'See the AI agent on a sample resume' }).waitFor()
  await page.evaluate(() => document.fonts.ready)
  await hold(6000)

  // 1. The resume and the job
  await show(page.getByRole('heading', { name: 'The resume and the job' }), 6000)

  // 2. The fit check: the verdict, then the quoted requirements
  await show(page.getByRole('heading', { name: 'Fit check' }), 6000)
  await down(420, 5000)
  await down(420, 4000)

  // 3. The gap questions and the sample answers
  await show(page.getByRole('heading', { name: 'Gap questions' }), 5000)
  await down(420, 4500)

  // 4. The cover letter, with the sources of its first paragraph
  await show(page.getByRole('heading', { name: 'Cover letter and tailored resume' }), 4000)
  const sources = page.locator('details').filter({ hasText: /^From your/ }).first()
  await sources.locator('summary').click()
  await hold(5500)
  await down(380, 4000)

  // The tailored resume beside the original
  await show(page.getByRole('heading', { name: 'Your tailored resume' }), 6000)
  await down(420, 4500)

  // What the checks removed, when they removed anything
  const removed = page.locator('details').filter({ hasText: /^Removed by the checks/ })
  if (await removed.count() > 0) {
    await removed.locator('summary').click()
    await show(removed, 5500)
  }

  await show(page.getByRole('heading', { name: 'Try it on your own resume' }), 4000, 200)
} finally {
  await browser.close()
}

const gif = GIFEncoder()
for (const frame of frames) {
  const palette = quantize(frame.data, 256)
  gif.writeFrame(applyPalette(frame.data, palette), frame.width, frame.height, { palette, delay: frame.delay })
}
gif.finish()
const bytes = gif.bytes()
writeFileSync(values.out, bytes)

const seconds = frames.reduce((sum, frame) => sum + frame.delay, 0) / 1000
console.log(`Wrote ${values.out}: ${frames.length} frames, ${seconds.toFixed(0)} s, ${(bytes.length / 1024 / 1024).toFixed(1)} MB`)
