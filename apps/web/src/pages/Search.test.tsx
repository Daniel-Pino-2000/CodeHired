import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { clearFetchCache } from '../hooks/useFetch.ts'
import SearchPage from './Search.tsx'

const job = (id: string) => ({
  id,
  title: `Job ${id}`,
  company: 'Acme',
  location: 'Remote',
  workplace: 'remote',
  level: 'mid',
  technologies: ['react'],
  createdAt: '2026-12-10T00:00:00.000Z'
})

function stubApi ({ semantic = 200 } = {}) {
  const fetch = vi.fn(async (url: string) => {
    if (url.startsWith('/api/jobs') && url.includes('mode=semantic')) {
      return semantic === 200
        ? Response.json({ data: [{ ...job('near'), similarity: 0.7 }], total: 1, limit: 10, offset: 0, mode: 'semantic' })
        : Response.json({ error: 'Search by meaning is unavailable right now. Try a keyword search.' }, { status: semantic })
    }
    if (url.startsWith('/api/jobs')) return Response.json({ data: [job('word')], total: 1, limit: 10, offset: 0 })
    if (url.startsWith('/api/sources')) return Response.json({ data: [], updatedAt: null })
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function Search () {
  return <output data-testid='search'>{useLocation().search}</output>
}

const renderPage = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path='/jobs' element={<><SearchPage /><Search /></>} /></Routes>
  </MemoryRouter>
)

const jobsCalls = (fetch: ReturnType<typeof stubApi>) =>
  fetch.mock.calls.map(([url]) => url).filter((url) => url.startsWith('/api/jobs'))

describe('SearchPage, Keywords or Meaning', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    clearFetchCache()
  })

  test('offers the choice only with text, keywords first', async () => {
    stubApi()
    renderPage('/jobs')
    expect(await screen.findByRole('link', { name: 'Job word' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Match the text by' })).not.toBeInTheDocument()
  })

  test('searches by meaning, without an order, and keeps it in the URL', async () => {
    const fetch = stubApi()
    renderPage('/jobs?text=protect%20networks&sort=newest')
    expect(await screen.findByRole('link', { name: 'Job word' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Keywords' })).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Meaning' }))

    expect(await screen.findByRole('link', { name: 'Job near' })).toBeInTheDocument()
    expect(screen.getByTestId('search')).toHaveTextContent('mode=semantic')
    expect(jobsCalls(fetch).at(-1)).toBe('/api/jobs?text=protect+networks&mode=semantic&limit=10&offset=0')
    expect(screen.queryByLabelText('Sort by')).not.toBeInTheDocument()
  })

  test('says when meaning is unavailable, and goes back to keywords', async () => {
    stubApi({ semantic: 503 })
    renderPage('/jobs?text=react&mode=semantic')

    expect(await screen.findByText('Search by meaning is unavailable right now. Try a keyword search.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Search by keywords' }))
    expect(await screen.findByRole('link', { name: 'Job word' })).toBeInTheDocument()
    expect(screen.getByTestId('search')).not.toHaveTextContent('mode=')
  })
})
