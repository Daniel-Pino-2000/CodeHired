import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// "Strengthen my resume for my target roles" (#135): the page, its questions and its result, on a
// desktop and a phone-width screen. The agent service doesn't run in these tests, and e2e users
// have no uploaded resume: the agent's answers and the resume's text are answered here. So is the
// session: a sign-up per test would push a run past the API's 10 sign-ups an IP per 15 minutes
// (#204).
const TARGETS = {
  jobs: [
    { id: 'job-1', title: 'Frontend Engineer', company: 'Acme', level: 'mid' },
    { id: 'job-2', title: 'Full-Stack Engineer', company: 'Globex', level: 'senior' },
    { id: 'job-3', title: 'UI Engineer', company: 'Initech', level: 'mid' }
  ],
  demand: [
    { topic: 'react', label: 'React', jobs: 3, found_in: ['Line 2'], answered: false },
    { topic: 'postgresql', label: 'PostgreSQL', jobs: 2, found_in: [], answered: false },
    { topic: 'graphql', label: 'GraphQL', jobs: 2, found_in: [], answered: false },
    { topic: 'vite', label: 'Vite', jobs: 1, found_in: [], answered: false }
  ]
}

const QUESTIONS = {
  targets: TARGETS,
  questions: ['PostgreSQL', 'GraphQL'].map((label) => ({
    topic: label.toLowerCase(),
    label,
    question: `2 of your 3 top recommended jobs ask for ${label}, and your resume doesn't mention it. Have you used it? If so, where and how?`,
    quote: null,
    required: true,
    answer: null
  }))
}

const RESUME = 'Ada Tester\nFrontend Developer, Pixel & Co, 2020 - 2024\n- Built React components for the checkout\nSkills: React, CSS'

const RESULT = {
  targets: { ...TARGETS, demand: TARGETS.demand.map((d) => (d.topic === 'graphql' ? { ...d, answered: true } : d)) },
  suggestions: [
    { id: 'S1', kind: 'add', sources: ['A1', 'L2'], replaces: '', after: 'L3', text: 'Built the GraphQL queries for the checkout', skills: [], why: '2 of your 3 target jobs ask for GraphQL.' }
  ],
  removed: [{ part: 'suggestion', text: 'Built PostgreSQL schemas', reason: "Not in your resume or answers: the skill 'PostgreSQL'.", by: 'code' }],
  sources: [
    { id: 'L2', kind: 'resume', text: 'Frontend Developer, Pixel & Co, 2020 - 2024' },
    { id: 'L3', kind: 'resume', text: '- Built React components for the checkout' },
    { id: 'A1', kind: 'answer', text: 'GraphQL: I wrote the checkout queries' }
  ],
  resume_reviewed_at: null,
  answers_used: 1,
  model: 'scripted',
  prompt_version: '1',
  generated_at: '2026-12-16T00:00:00+00:00'
}

const USER = {
  id: 1,
  email: 'ada@example.com',
  name: 'Ada Tester',
  role: 'candidate',
  createdAt: '2026-12-01T00:00:00Z',
  emailVerified: true,
  verifyBy: null,
  verificationRequired: false
}

async function answerAgent (page: Page) {
  await page.route('**/auth/me', (route) => route.fulfill({ json: { user: USER } }))
  await page.route('**/agent/strengthen/questions', (route) => route.fulfill({ json: QUESTIONS }))
  await page.route('**/agent/strengthen', (route) => route.fulfill({ json: RESULT }))
  await page.route('**/api/me/resume/facts/*', (route) => route.fulfill({ json: { topic: 'graphql', question: 'q', answer: 'a', updatedAt: 'x' } }))
  await page.route('**/api/me/resume/text', (route) => route.fulfill({ json: { fileName: 'cv.pdf', uploadedAt: 'x', text: RESUME, truncated: false } }))
}

async function expectNoViolations (page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  expect(violations.map((violation) => violation.id)).toEqual([])
}

for (const [screen, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 375, height: 812 }]] as const) {
  test(`on a ${screen} screen, the target roles, the questions and the strengthened resume`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await answerAgent(page)

    await page.goto('/profile/strengthen')
    await expect(page.getByRole('heading', { name: 'What your top 3 recommended jobs ask for' })).toBeVisible()
    await expect(page.getByText('Fewer of them ask for Vite.')).toBeVisible()
    await expectNoViolations(page)

    await page.getByRole('textbox', { name: /ask for GraphQL/ }).fill('I wrote the checkout queries')
    await page.getByRole('button', { name: 'Strengthen my resume' }).click()
    await expect(page.getByRole('heading', { name: 'Your strengthened resume' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Gaps worth learning' })).toBeVisible()
    await expect(page.getByText('Built the GraphQL queries for the checkout').first()).toBeVisible()
    await expectNoViolations(page)

    // Nothing wider than the screen
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  })
}
