import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import type { MatchesResponse, RecommendationsResponse, RecommendedJob } from '@codehired/shared/api'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { clearFetchCache } from '../hooks/useFetch.ts'
import RecommendationsPage from './Recommendations.tsx'

const fit = { score: 80, matchedSkills: ['react'], missingSkills: [], levelMatch: 'match', workplaceMatch: 'match', reason: '80/100.' }
const job = (id: string): RecommendedJob => ({
  id,
  title: `Job ${id}`,
  company: 'Acme',
  location: 'Remote',
  workplace: 'remote',
  level: 'mid',
  technologies: ['react'],
  createdAt: '2026-12-10T00:00:00.000Z',
  fit
}) as unknown as RecommendedJob

const BY_FIT: RecommendationsResponse = { data: [job('fit-1')], total: 1, limit: 10, offset: 0, needsSkills: false }
const matches = (resume: MatchesResponse['resume']): MatchesResponse => ({
  data: resume === 'ready' ? [{ ...job('resume-1'), similarity: 0.61 }] : [],
  total: resume === 'ready' ? 1 : 0,
  limit: 10,
  offset: 0,
  resume,
  ranking: 'combined'
})

function stubApi (resume: MatchesResponse['resume']) {
  const fetch = vi.fn(async (url: string) => {
    if (url.startsWith('/api/me/matches')) return Response.json(matches(resume))
    if (url.startsWith('/api/me/recommendations')) return Response.json(BY_FIT)
    if (url.startsWith('/api/sources')) return Response.json({ data: [], updatedAt: null })
    if (url === '/api/me/applications') return Response.json({ data: [], total: 0 })
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function Search () {
  return <output data-testid='search'>{useLocation().search}</output>
}

const renderPage = (path = '/recommendations') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path='/recommendations' element={<><RecommendationsPage /><Search /></>} /></Routes>
  </MemoryRouter>
)

describe('RecommendationsPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    clearFetchCache()
  })

  test('ranks by the resume by default, with the filters', async () => {
    const fetch = stubApi('ready')
    renderPage('/recommendations?level=mid')

    expect(await screen.findByRole('link', { name: 'Job resume-1' })).toBeInTheDocument()
    expect(screen.getByText('1 job closest to your resume, best match first')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Matches my resume' })).toHaveAttribute('aria-pressed', 'true')
    const url = fetch.mock.calls.map(([called]) => called).find((called) => called.startsWith('/api/me/matches'))
    expect(url).toBe('/api/me/matches?level=mid&limit=10&offset=0')
    expect(fetch.mock.calls.some(([called]) => called.startsWith('/api/me/recommendations'))).toBe(false)
  })

  test('switches to the fit score and keeps the choice in the URL', async () => {
    stubApi('ready')
    renderPage()
    await screen.findByRole('link', { name: 'Job resume-1' })

    await userEvent.click(screen.getByRole('button', { name: 'Fit score' }))

    expect(await screen.findByRole('link', { name: 'Job fit-1' })).toBeInTheDocument()
    expect(screen.getByText('1 job uses your skills, best fit first')).toBeInTheDocument()
    expect(screen.getByTestId('search')).toHaveTextContent('?rank=fit')
  })

  test('falls back to the fit score without a resume, and says how to rank by one', async () => {
    stubApi('missing')
    renderPage()

    expect(await screen.findByRole('link', { name: 'Job fit-1' })).toBeInTheDocument()
    expect(screen.getByText(/Upload your resume on/)).toHaveTextContent('Upload your resume on your profile to rank jobs by it. Until then, by fit score:')
  })

  test('asked for by name without a resume, offers the fit score instead', async () => {
    stubApi('unavailable')
    renderPage('/recommendations?rank=resume')

    expect(await screen.findByRole('heading', { name: 'Ranking by resume is unavailable' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Rank by fit score instead' }))
    expect(await screen.findByRole('link', { name: 'Job fit-1' })).toBeInTheDocument()
    expect(screen.getByTestId('search')).toHaveTextContent('?rank=fit')
  })
})
