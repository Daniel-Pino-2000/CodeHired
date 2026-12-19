import type { ModelCallStats } from '@codehired/shared/api'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { rangeDays } from '../utils/days.ts'
import AdminAiPage from './AdminAi.tsx'

const STATS: ModelCallStats = {
  since: '2026-11-19',
  days: 30,
  totalCalls: 12,
  perDay: [
    { day: '2026-12-17', feature: 'chat', calls: 8, outcomes: { ok: 6, 'rate-limited': 1, 'daily-limit': 0, error: 1, paused: 0 }, inputTokens: 9000, outputTokens: 600 },
    { day: '2026-12-18', feature: 'tailor', calls: 4, outcomes: { ok: 4, 'rate-limited': 0, 'daily-limit': 0, error: 0, paused: 0 }, inputTokens: 6000, outputTokens: 900 }
  ],
  features: [
    { feature: 'tailor', calls: 4, errorShare: 0, rateLimitShare: 0, p50Ms: 4200, p95Ms: 9100 },
    { feature: 'chat', calls: 8, errorShare: 0.125, rateLimitShare: 0.125, p50Ms: 1500, p95Ms: 6000 }
  ],
  tokensPerDay: [{ day: '2026-12-17', tokens: 9600, calls: 7 }, { day: '2026-12-18', tokens: 6900, calls: 4 }],
  last24Hours: { calls: 37, tokens: 52_000 },
  removals: [{ day: '2026-12-18', feature: 'tailor', promptVersion: '5', documents: 2, claimsRemoved: 1, verifierRemoved: 3 }],
  modelRequestsPerDay: 100,
  siteTokensPerDay: 160_000,
  feedback: {
    outcomes: [
      { day: '2026-12-17', feature: 'tailor', promptVersion: '5', part: 'replace', kept: 2, edited: 1, rejected: 1, regenerated: 0, editDistance: 12 },
      { day: '2026-12-18', feature: 'tailor', promptVersion: '5', part: 'replace', kept: 1, edited: 1, rejected: 0, regenerated: 0, editDistance: 30 },
      { day: '2026-12-18', feature: 'tailor', promptVersion: '5', part: 'add', kept: 0, edited: 0, rejected: 2, regenerated: 0, editDistance: 0 },
      { day: '2026-12-18', feature: 'tailor', promptVersion: '5', part: 'letter', kept: 0, edited: 0, rejected: 0, regenerated: 1, editDistance: 0 },
      { day: '2026-12-18', feature: 'strengthen', promptVersion: '3', part: 'skills', kept: 1, edited: 0, rejected: 0, regenerated: 0, editDistance: 0 }
    ],
    ratings: [
      { day: '2026-12-18', feature: 'tailor', promptVersion: '5', up: 3, down: 2, reasons: { invented: 1, generic: 1, tone: 0 } },
      { day: '2026-12-18', feature: 'fit-check', promptVersion: '3', up: 1, down: 0, reasons: { invented: 0, generic: 0, tone: 0 } }
    ]
  }
}

function stubApi (status = 200) {
  const fetch = vi.fn(async (url: string) => {
    if (url.startsWith('/api/admin/ai') && status === 200) return Response.json(STATS)
    return Response.json({ error: 'Route GET /ai not found' }, { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const renderPage = () => render(<MemoryRouter initialEntries={['/admin/ai']}><AdminAiPage /></MemoryRouter>)

describe('AdminAiPage', () => {
  afterEach(() => vi.unstubAllGlobals())

  test('shows the calls, shares, latencies, request and token charts and removals', async () => {
    stubApi()
    renderPage()

    // The heading shows before the data: wait for the chart the data draws
    expect(await screen.findByRole('img', { name: /Tokens per day over 30 days, against the site's budget of 160,000/ })).toBeInTheDocument()
    // Groq's limit is on requests, over a rolling 24 hours (#261)
    expect(screen.getByRole('img', { name: "Requests per day over 30 days, against Groq's limit of 100 in any 24 hours" })).toBeInTheDocument()
    expect(screen.getByText('Requests, last 24 hours').nextSibling).toHaveTextContent('37 of 100')
    expect(screen.queryByText(/a limit of 200,000/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Model calls' })).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading the calls' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Chat' })).toBeInTheDocument()
    const chat = screen.getByRole('row', { name: /^Chat/ })
    expect(within(chat).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['8', '12.5%', '12.5%', '1.5 s', '6.0 s'])
    const removal = screen.getByRole('row', { name: /2026-12-18/ })
    expect(within(removal).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Tailoring', 'v5', '2', '0.5', '1.5'])
    // 1 error and 1 rate limit of 12 calls
    expect(screen.getAllByText('8.3%')).toHaveLength(2)
  })

  test('shows acceptance by prompt version, every kind of suggestion and the thumbs (#234)', async () => {
    stubApi()
    renderPage()

    expect(await screen.findByRole('img', { name: 'Tailoring, prompt v5: suggestions accepted per day' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Strengthen, prompt v3: suggestions accepted per day' })).toBeInTheDocument()
    const cells = (name: RegExp) => within(screen.getByRole('row', { name })).getAllByRole('cell').map((cell) => cell.textContent)
    // Two days summed: 3 kept, 2 edited, 1 turned down
    expect(cells(/^Tailoring v5 Reworded lines/)).toEqual(['v5', 'Reworded lines', '3', '2', '1', '0', '83.3%', '21 chars'])
    expect(cells(/^Tailoring v5 New lines/)).toEqual(['v5', 'New lines', '0', '0', '2', '0', '0%', '–'])
    expect(cells(/^Tailoring v5 Whole letters/)).toEqual(['v5', 'Whole letters', '0', '0', '0', '1', '–', '–'])
    expect(cells(/^Tailoring v5 3 2/)).toEqual(['v5', '3', '2', '1', '1', '0'])
    expect(cells(/^Fit check v3/)).toEqual(['v3', '1', '0', '0', '0', '0'])
  })

  test('asks the API for another range', async () => {
    const fetch = stubApi()
    renderPage()
    await screen.findByRole('img', { name: /Tokens per day over 30 days/ })

    await userEvent.click(screen.getByRole('button', { name: '7 days' }))

    expect(fetch).toHaveBeenCalledWith('/api/admin/ai?days=7', expect.objectContaining({ credentials: 'include' }))
  })

  test('is Not found for anyone the API turns away', async () => {
    stubApi(404)
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Nothing to see here' })).toBeInTheDocument()
    expect(screen.queryByText('Model calls')).not.toBeInTheDocument()
  })

  test('lists every day of the range', () => {
    expect(rangeDays('2026-12-30', 3)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01'])
  })
})
