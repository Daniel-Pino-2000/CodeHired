import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import type { DigestJob, DigestResponse } from '@codehired/shared/api'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { clearFetchCache } from '../hooks/useFetch.ts'
import TodayPage from './Today.tsx'

const fit = { score: 90, matchedSkills: ['python'], missingSkills: [], levelMatch: 'match', workplaceMatch: 'match', reason: '90/100.' }
const job = (id: string, fields: Partial<DigestJob> = {}) => ({
  id,
  title: `Job ${id}`,
  company: 'Acme',
  location: 'Remote',
  workplace: 'remote',
  level: 'senior',
  technologies: ['python'],
  createdAt: '2026-12-10T00:00:00.000Z',
  fit,
  verdict: 'strong',
  why: `Why ${id}.`,
  ruledOutBy: null,
  toCheck: [],
  ...fields
}) as DigestJob

const DIGEST: DigestResponse = {
  since: '2026-12-10T00:00:00Z',
  until: '2026-12-11T00:00:00Z',
  needsSkills: false,
  total: 3,
  worthApplying: [job('good', { toCheck: [{ category: 'clearance', requirement: 'Clearance', quote: 'Must hold a Secret clearance.' }] })],
  ruledOut: [job('office', { verdict: 'not_a_fit', ruledOutBy: { category: 'office_days', requirement: 'Office', quote: 'Three days a week in Denver.' } })],
  notChecked: [job('unread', { verdict: null })]
}

function stubApi (digest: DigestResponse) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/me/today')) return Response.json(digest)
    if (url === '/api/me/digest') return Response.json({ frequency: init?.method === 'PUT' ? JSON.parse(String(init.body)).frequency : 'off' })
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const renderPage = (path = '/today') => render(<MemoryRouter initialEntries={[path]}><TodayPage /></MemoryRouter>)

describe('TodayPage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    clearFetchCache()
  })

  test('shows each section with its quotes', async () => {
    stubApi(DIGEST)
    renderPage()

    const worth = await screen.findByRole('region', { name: 'Worth applying to' })
    expect(within(worth).getByText('Job good')).toBeInTheDocument()
    expect(within(worth).getByText('Must hold a Secret clearance.')).toBeInTheDocument()
    const ruledOut = screen.getByRole('region', { name: 'Looks good, but...' })
    expect(within(ruledOut).getByText('Three days a week in Denver.')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Not checked yet' })).getByText('Job unread')).toBeInTheDocument()
  })

  test('the last week asks for 7 days', async () => {
    const fetch = stubApi(DIGEST)
    renderPage()
    await screen.findByText('Job good')
    await userEvent.click(screen.getByRole('button', { name: 'Last week' }))
    expect(fetch).toHaveBeenCalledWith('/api/me/today?days=7', expect.anything())
  })

  test('asks for skills while the profile has none', async () => {
    stubApi({ ...DIGEST, needsSkills: true, total: 0, worthApplying: [], ruledOut: [], notChecked: [] })
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Add your skills first' })).toBeInTheDocument()
  })

  test('turns the email on', async () => {
    const fetch = stubApi({ ...DIGEST, total: 0, worthApplying: [], ruledOut: [], notChecked: [] })
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Nothing new for you yet' })).toBeInTheDocument()

    const select = screen.getByLabelText('Email me these jobs')
    await vi.waitFor(() => expect(select).toBeEnabled())
    await userEvent.selectOptions(select, 'daily')
    expect(fetch).toHaveBeenCalledWith('/api/me/digest', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ frequency: 'daily' }) }))
    expect(await screen.findByText(/link to unsubscribe in every email/)).toBeInTheDocument()
  })
})
