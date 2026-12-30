import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { CompanyRef, DigestJob, Job, JobFit, SavedJob } from '../packages/shared/api.d.ts'
import { registerUser } from './support/auth.ts'

// No job card is wider than a phone screen (#365), on every page that shows cards. The lists are
// answered here with made-up jobs that have everything a card can hold, at the lengths that broke it.
const DAY_MS = 24 * 60 * 60 * 1000
const company: CompanyRef = { id: 1, name: 'Northwind International Logistics Group', slug: 'northwind', logoUrl: null }
const fit: JobFit = {
  score: 100,
  matchedSkills: ['typescript', 'react'],
  missingSkills: ['postgresql', 'kubernetes'],
  levelMatch: 'match',
  workplaceMatch: 'match',
  reason: '100/100'
}

const fullCard: Job & SavedJob & DigestJob = {
  id: 'wide-1',
  title: 'Senior Full Stack Software Engineer, Customer Platform and Developer Experience',
  company: company.name,
  location: 'San Francisco Bay Area, California, United States',
  workplace: 'hybrid',
  level: 'senior',
  employmentType: 'full-time',
  salaryMin: 117_500,
  salaryMax: 182_500,
  salaryReadAs: 'hour',
  currency: 'USD',
  technologies: ['typescript', 'react', 'postgresql', 'kubernetes', 'node', 'aws'],
  description: 'Build things.',
  descriptionIsSnippet: true,
  reportsClosing: false,
  createdAt: new Date(Date.now() - 21 * DAY_MS).toISOString(),
  postedAt: null,
  closesAt: null,
  source: { id: 'adzuna', name: 'Adzuna', publisher: null, url: 'https://jobs.example.com/a', credit: { text: 'Jobs by Adzuna', url: 'https://www.adzuna.com' } },
  companyProfile: company,
  savedAt: new Date().toISOString(),
  open: false,
  fit,
  verdict: 'strong',
  why: 'A good fit',
  ruledOutBy: null,
  toCheck: []
}
const jobs = [
  fullCard,
  // Words with nowhere to break, as in German titles
  { ...fullCard, id: 'wide-2', title: 'Datenbankanwendungsentwicklerin (m/w/d)', company: 'Softwareentwicklungsgesellschaft', companyProfile: null }
]

async function serveWideJobs (page: Page) {
  const list = { data: jobs, total: jobs.length, limit: 20, offset: 0 }
  await page.route(/\/api\/(jobs|me\/saved-jobs|me\/recommendations)(\?|$)/, (route) => route.fulfill({ json: { ...list, needsSkills: false } }))
  await page.route('**/api/companies/northwind', (route) => route.fulfill({ json: { ...company, website: null, ats: null, openJobs: 2 } }))
  await page.route('**/api/me/today?*', (route) => route.fulfill({
    json: { since: fullCard.createdAt, until: fullCard.createdAt, needsSkills: false, savedSearches: 0, total: 2, worthApplying: jobs, ruledOut: [], notChecked: [], toConfirm: [] }
  }))
}

// What sticks out of its card, or of the screen, by more than a rounding error
const overflowing = (page: Page) => page.evaluate(() => {
  const screen = document.documentElement.clientWidth
  const found = [...document.querySelectorAll('article')].flatMap((card) => {
    const { left, right } = card.getBoundingClientRect()
    return [card, ...card.querySelectorAll('*:not(.visually-hidden)')]
      .filter((element) => {
        // The text's own box: a word can stick out of an element that fits
        const range = document.createRange()
        range.selectNodeContents(element)
        const edges = [element.getBoundingClientRect(), range.getBoundingClientRect()]
        return edges.some((box) => box.width > 0 && (box.right > Math.min(right, screen) + 0.5 || box.left < left - 0.5))
      })
      .map((element) => `${element.tagName.toLowerCase()}: ${element.textContent?.slice(0, 40)}`)
  })
  return { found, sideways: document.documentElement.scrollWidth - screen }
})

for (const width of [320, 375]) {
  test(`job cards fit a ${width} px screen on every page that shows them`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 })
    await registerUser(page)
    await serveWideJobs(page)

    for (const path of ['/saved', '/search', '/', '/companies/northwind', '/recommendations?rank=fit', '/today']) {
      await page.goto(path)
      await expect(page.getByRole('article').filter({ hasText: fullCard.title }).first()).toBeVisible()
      await expect(page.getByRole('article').filter({ hasText: jobs[1]!.title }).first()).toBeVisible()
      expect.soft(await overflowing(page), path).toEqual({ found: [], sideways: 0 })
    }
  })
}
