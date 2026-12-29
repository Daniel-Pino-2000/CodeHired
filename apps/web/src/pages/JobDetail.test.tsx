import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import type { JobDetail } from '@codehired/shared/api'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { clearFetchCache } from '../hooks/useFetch.ts'
import JobDetailPage from './JobDetail.tsx'

const DAY_MS = 24 * 60 * 60 * 1000

const job = (daysOld: number, fields: Partial<JobDetail> = {}): JobDetail => ({
  id: 'a',
  title: 'Backend Engineer',
  company: 'Acme',
  location: 'Denver, CO',
  workplace: 'onsite',
  level: 'mid',
  employmentType: 'full-time',
  salaryMin: null,
  salaryMax: null,
  currency: 'USD',
  technologies: [],
  description: 'Build things.',
  descriptionIsSnippet: true,
  reportsClosing: false,
  createdAt: new Date(Date.now() - daysOld * DAY_MS - 60_000).toISOString(),
  postedAt: null,
  closesAt: null,
  source: { id: 'adzuna', name: 'Adzuna', publisher: null, url: 'https://jobs.example.com/a', credit: null },
  companyProfile: null,
  descriptionHtml: null,
  alsoPostedOn: [],
  ...fields
})

async function renderJob (detail: JobDetail) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url === '/api/jobs/a' ? Response.json(detail) : new Response(null, { status: 404 })))
  render(
    <MemoryRouter initialEntries={['/jobs/a']}>
      <Routes><Route path='/jobs/:id' element={<JobDetailPage />} /></Routes>
    </MemoryRouter>
  )
  await screen.findByRole('heading', { name: 'Backend Engineer' })
}

describe('JobDetailPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    clearFetchCache()
  })

  test('warns that an older job may have closed when its source never says so', async () => {
    await renderJob(job(9))

    const link = screen.getByRole('link', { name: 'check the posting' })
    expect(link.parentElement).toHaveTextContent('Posted 9 days ago on Adzuna. It may have closed: check the posting before you tailor your resume.')
    expect(link).toHaveAttribute('href', 'https://jobs.example.com/a')
  })

  test('says nothing in the first week', async () => {
    await renderJob(job(6))
    expect(screen.queryByText(/may have closed/)).toBeNull()
  })

  test('says nothing about a job from a source that reports closings, however old', async () => {
    await renderJob(job(200, { reportsClosing: true }))
    expect(screen.queryByText(/may have closed/)).toBeNull()
  })
})
