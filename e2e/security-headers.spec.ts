import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import vercel from '../vercel.json' with { type: 'json' }
import { registerUser } from './support/auth.ts'

// The security headers (#361). The site under test is the built one, sent with vercel.json's
// headers, so what the Content-Security-Policy blocks here is what production would block. Add a
// feature that loads something new to these tests, and its source to the policy (docs/deploy.md).
const LOGO = 'https://logos.example.com/acme.png'
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

type WithBlocked = typeof globalThis & { blocked: string[], ran?: boolean }

// Outside servers are answered here, so nothing depends on them; the policy applies all the same
async function answerOutside (page: Page) {
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({
    contentType: 'text/css',
    body: "@font-face { font-family: 'DM Sans'; src: url(https://fonts.gstatic.com/s/test.woff2) format('woff2') }"
  }))
  await page.route('https://fonts.gstatic.com/**', (route) => route.fulfill({ status: 404 }))
  await page.route('**/_vercel/insights/script.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: 'window.analyticsRan = true'
  }))
}

// Everything the policy blocked since the page loaded, as "directive: what"
async function watchBlocked (page: Page) {
  await page.addInitScript(() => {
    const blocked: string[] = []
    ;(globalThis as WithBlocked).blocked = blocked
    document.addEventListener('securitypolicyviolation', (event) => {
      blocked.push(`${event.effectiveDirective}: ${event.blockedURI}`)
    })
  })
  return () => page.evaluate(() => (globalThis as WithBlocked).blocked)
}

test('vercel.json gives every address the security headers', async ({ page }) => {
  const rule = vercel.headers.find(({ source }) => source === '/(.*)')
  const sent = Object.fromEntries((rule?.headers ?? []).map(({ key, value }) => [key.toLowerCase(), value]))
  // No other site may frame this one, whether the rest of the policy is enforced or report-only
  expect(sent['content-security-policy']).toContain("frame-ancestors 'none'")

  // The preview server enforces a report-only policy (vite.config.ts)
  const { 'content-security-policy-report-only': reportOnly, ...headers } = sent
  if (reportOnly) headers['content-security-policy'] = reportOnly
  expect(headers['x-content-type-options']).toBe('nosniff')
  expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin')

  const policy = headers['content-security-policy'] ?? ''
  const scripts = policy.split(';').map((directive) => directive.trim()).find((directive) => directive.startsWith('script-src '))
  expect(scripts).toBe("script-src 'self'")
  expect(policy).toContain("frame-ancestors 'none'")

  // The tests below prove nothing unless the page they open really has them
  const response = await page.goto('/')
  expect(response?.headers()).toMatchObject(headers)
})

test('nothing the pages load is blocked', async ({ page }) => {
  await answerOutside(page)
  const blocked = await watchBlocked(page)

  // Each is a full page load, so the list starts again: it is read before leaving the page
  for (const path of ['/', '/search', '/sources', '/login', '/register', '/privacy', '/demo', '/assistant']) {
    const font = page.waitForRequest('https://fonts.gstatic.com/**')
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await font
    await expect.poll(() => page.evaluate(() => 'analyticsRan' in window)).toBe(true)
    expect(await blocked(), path).toEqual([])
  }

  await page.goto('/search')
  await page.getByRole('article').first().getByRole('link').first().click()
  await expect(page.getByRole('heading', { name: 'About the role' })).toBeVisible()
  expect(await blocked(), 'a job').toEqual([])
})

test('a company logo from another site shows', async ({ page }) => {
  await answerOutside(page)
  const blocked = await watchBlocked(page)
  await page.route(LOGO, (route) => route.fulfill({ contentType: 'image/png', body: PIXEL }))
  await page.route(/\/api\/companies\/[^/?]+(\?.*)?$/, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), logoUrl: LOGO } })
  })

  await page.goto('/search')
  await page.getByRole('article').first().getByRole('link').first().click()
  await page.locator('main a[href^="/companies/"]').first().click()
  const logo = page.locator(`img[src="${LOGO}"]`)
  await expect(logo).toBeVisible()
  await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1)
  expect(await blocked()).toEqual([])
})

test('the Word and PDF downloads are made and saved', async ({ page }) => {
  await answerOutside(page)
  const blocked = await watchBlocked(page)
  await page.goto('/demo')

  for (const [format, firstBytes] of [['DOCX', 'PK'], ['PDF', '%PDF']] as const) {
    const saved = page.waitForEvent('download')
    await page.getByRole('button', { name: new RegExp(format) }).first().click()
    const file = await (await saved).path()
    expect(readFileSync(file).subarray(0, firstBytes.length).toString('latin1')).toBe(firstBytes)
  }
  expect(await blocked()).toEqual([])
})

test('signed in, a resume uploads to the file store and the assistant answers', async ({ page }) => {
  await answerOutside(page)
  const blocked = await watchBlocked(page)
  await registerUser(page)

  // No file store in these tests: the API's answers are made up, and the browser's own request to
  // the store is answered here
  const file = { fileName: 'cv.pdf', contentType: 'application/pdf', sizeBytes: 8, uploadedAt: '2026-12-30T00:00:00Z', hasText: true, suggestedSkills: [] }
  await page.route('**/api/me/resume', (route) => route.fulfill({
    json: route.request().method() === 'POST' ? file : { uploadsEnabled: true, maxSizeBytes: 5_000_000, file: null }
  }))
  const delegation = Buffer.from(JSON.stringify({ storeId: 'store_test' })).toString('base64url')
  await page.route('**/api/me/resume/upload-url', (route) => route.fulfill({
    json: { type: 'blob.generate-presigned-url', presignedUrlPayload: { delegationToken: `${delegation}.x`, signature: 'x', params: {} } }
  }))
  let stored = 0
  await page.route('https://vercel.com/api/blob/**', async (route) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }
    if (route.request().method() === 'OPTIONS') return await route.fulfill({ status: 204, headers: cors })
    stored++
    await route.fulfill({ headers: cors, json: { url: 'https://test.private.blob.vercel-storage.com/cv.pdf', downloadUrl: '', pathname: 'cv.pdf', contentType: 'application/pdf', contentDisposition: '' } })
  })

  await page.goto('/profile')
  await page.locator('input[type="file"]').setInputFiles({ name: 'cv.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7') })
  await expect(page.getByText('cv.pdf')).toBeVisible()
  expect(stored).toBe(1)
  expect(await blocked()).toEqual([])

  const answer = 'Backend Engineer looks like a good fit.'
  await page.route('**/agent/chat/stream', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: [
      ['start', { chats_left_today: 4 }],
      ['text', { text: answer }],
      ['done', { answer, stop_reason: 'answer', pending_actions: [], tool_calls: [], trajectory_id: 't1', steps: 1, chats_left_today: 4 }]
    ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  }))
  await page.goto('/assistant')
  await page.getByLabel('Message to the assistant').fill('Any backend jobs?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText(answer)).toBeVisible()
  expect(await blocked()).toEqual([])
})

// What the policy is for: HTML that got past the sanitizer
test('scripts in the page or from another site do not run', async ({ page }) => {
  await answerOutside(page)
  const blocked = await watchBlocked(page)
  await page.route('https://evil.example.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: 'window.ran = true' }))
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

  await page.evaluate(() => {
    const div = document.createElement('div')
    div.innerHTML = '<img src="/favicon.svg" onload="window.ran = true"><a href="javascript:void(window.ran = true)">x</a>'
    document.body.append(div)
    div.querySelector('a')!.click()
    const inline = document.createElement('script')
    inline.textContent = 'window.ran = true'
    const outside = document.createElement('script')
    outside.src = 'https://evil.example.com/x.js'
    document.body.append(inline, outside)
  })

  await expect.poll(async () => (await blocked()).toSorted()).toEqual([
    'script-src-attr: inline',
    'script-src-elem: https://evil.example.com/x.js',
    'script-src-elem: inline',
    'script-src-elem: inline'
  ])
  expect(await page.evaluate(() => (globalThis as WithBlocked).ran)).toBeUndefined()
})
