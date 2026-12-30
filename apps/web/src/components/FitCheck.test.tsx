import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import type { FitCheckResult } from '../services/agent.ts'
import { useAuthStore } from '../store/authStore.ts'
import { FitCheck } from './FitCheck.tsx'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const RESULT: FitCheckResult = {
  job_id: 'job-1',
  verdict: 'not_a_fit',
  verdict_label: 'Not a fit',
  score: 82,
  reasons: ['Fit score 82/100: Strong fit.', 'Not a fit: the posting requires on-site five days a week.'],
  findings: [
    {
      category: 'work_authorization',
      requirement: 'US citizens only',
      quote: 'Must be a US citizen.',
      required: true,
      candidate: 'unknown',
      deal_breaker: true
    },
    {
      category: 'office_days',
      requirement: 'On-site five days a week',
      quote: 'This role is on-site in Austin five days a week.',
      required: true,
      candidate: 'gap',
      deal_breaker: true
    },
    {
      category: 'experience',
      requirement: '3+ years of Python',
      quote: '3+ years of Python experience.',
      required: true,
      candidate: 'meets',
      deal_breaker: true
    }
  ],
  matched_skills: ['python', 'postgresql'],
  missing_skills: ['kafka'],
  job_level: 'senior',
  wanted_levels: ['junior', 'mid'],
  level_match: 'close',
  job_workplace: 'onsite',
  wanted_workplaces: ['remote'],
  workplace_match: 'mismatch',
  not_stated: ['salary'],
  skills_source: 'profile',
  model: 'scripted',
  cached: false,
  checked_at: '2026-12-07T00:00:00+00:00'
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const renderCheck = () => render(<MemoryRouter initialEntries={['/jobs/job-1']}><FitCheck jobId='job-1' /></MemoryRouter>)

async function clickCheck () {
  await userEvent.click(screen.getByRole('button', { name: 'Am I a good fit?' }))
}

describe('FitCheck', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => { vi.unstubAllGlobals() })

  test('shows the verdict, the score and each requirement with its quote', async () => {
    const fetch = vi.fn(async () => json(RESULT))
    vi.stubGlobal('fetch', fetch)
    renderCheck()

    await clickCheck()

    expect(await screen.findByText('Not a fit')).toBeInTheDocument()
    expect(screen.getByText('Fit score 82/100')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('/agent/fit-check', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ job_id: 'job-1' })
    }))

    const toCheck = screen.getByRole('heading', { name: 'Requirements to check' }).parentElement!
    expect(within(toCheck).getByText('US citizens only')).toBeInTheDocument()
    expect(within(toCheck).getByText('“Must be a US citizen.”')).toBeInTheDocument()
    expect(within(toCheck).getByText('Deal-breaker')).toBeInTheDocument()

    const gaps = screen.getByRole('heading', { name: 'Your gaps' }).parentElement!
    expect(gaps).toHaveTextContent('On-site five days a week')
    expect(gaps).toHaveTextContent("Skills the job uses that your profile doesn't list: Kafka.")
    expect(gaps).toHaveTextContent("The job is Senior; you're looking for Junior or Mid-level.")
    expect(gaps).toHaveTextContent('The job is On-site; you want Remote.')

    const helps = screen.getByRole('heading', { name: 'What helps you' }).parentElement!
    expect(helps).toHaveTextContent('Your skills the job uses: Python and PostgreSQL.')
    expect(helps).toHaveTextContent('3+ years of Python')

    expect(screen.getByText("The posting doesn't mention salary.")).toBeInTheDocument()
    // Done: no button to ask again, only the thumbs
    expect(screen.queryByRole('button', { name: /good fit|Try again/ })).not.toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Was this check right?' })).toBeInTheDocument()
  })

  test('a posting too thin to score shows no score, and what it requires first (#319)', async () => {
    const reason = 'No fit score: the posting names no technologies to compare with your skills.'
    const unknown = { quote: 'Quoted from the posting.', candidate: 'unknown' as const, deal_breaker: false }
    vi.stubGlobal('fetch', vi.fn(async () => json({
      ...RESULT,
      verdict: 'possible',
      verdict_label: 'Too little to score',
      score: null,
      reasons: [reason],
      findings: [
        { ...unknown, category: 'other', requirement: 'Clear writing', required: false },
        { ...unknown, category: 'other', requirement: 'Fluent French', required: true }
      ],
      matched_skills: [],
      missing_skills: []
    })))
    renderCheck()

    await clickCheck()

    expect(await screen.findByText('Too little to score')).toBeInTheDocument()
    expect(screen.getByText('No fit score')).toBeInTheDocument()
    expect(screen.getByText(reason)).toBeInTheDocument()
    expect(screen.queryByText(/Strong fit|\/100/)).not.toBeInTheDocument()
    const toCheck = screen.getByRole('heading', { name: 'Requirements to check' }).parentElement!
    expect(within(toCheck).getAllByRole('listitem').map((item) => item.querySelector('strong')?.textContent)).toEqual(['Fluent French', 'Clear writing'])
  })

  describe('what a requirement was compared with (#362)', () => {
    const degree = { category: 'experience' as const, requirement: "Bachelor's degree in Computer Science", quote: 'Bachelor’s Degree Computer Science', required: true, deal_breaker: true }
    const showing = async (finding: Partial<FitCheckResult['findings'][number]>) => {
      vi.stubGlobal('fetch', vi.fn(async () => json({ ...RESULT, findings: [{ ...degree, candidate: 'unknown', compared: null, needs: null, after_hire: false, ...finding }] })))
      renderCheck()
      await clickCheck()
      return (await screen.findByText(degree.requirement)).closest('section')!
    }

    test('shows what it was compared with', async () => {
      const section = await showing({ candidate: 'meets', compared: { source: 'resume', text: 'BS in Computer Science' } })
      expect(within(section).getByRole('heading', { name: 'What helps you' })).toBeInTheDocument()
      expect(within(section).getByText('Your resume: BS in Computer Science')).toBeInTheDocument()
    })

    test('asks to review the resume first', async () => {
      const section = await showing({ needs: 'resume_review' })
      expect(within(section).getByRole('heading', { name: 'Requirements to check' })).toBeInTheDocument()
      expect(within(section).getByRole('link', { name: 'Review your resume' })).toHaveAttribute('href', '/profile/resume')
    })

    test('asks for a resume when there is none', async () => {
      const section = await showing({ needs: 'resume_upload' })
      expect(within(section).getByRole('link', { name: 'Upload your resume' })).toHaveAttribute('href', '/profile')
    })

    // The user's own side, or the field that is missing (#358)
    test('shows the location and work authorization the profile gave', async () => {
      const section = await showing({ category: 'work_authorization', candidate: 'meets', compared: { source: 'profile', text: 'US citizen' } })
      expect(within(section).getByText('Your profile: US citizen')).toBeInTheDocument()
    })

    test.each([
      ['location', 'Add your location', '/profile#location'],
      ['work_authorization', 'Add your work authorization', '/profile#work-authorization']
    ] as const)('links to the %s field when it is empty', async (needs, name, href) => {
      const section = await showing({ category: needs, needs })
      expect(within(section).getByRole('link', { name })).toHaveAttribute('href', href)
    })

    test('a certification to earn once hired is not one to check now', async () => {
      const section = await showing({ after_hire: true, deal_breaker: false })
      expect(within(section).getByRole('heading', { name: "To earn after you're hired" })).toBeInTheDocument()
      expect(within(section).queryByText('Deal-breaker')).not.toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Requirements to check' })).not.toBeInTheDocument()
    })
  })

  test('a thumb on the check is sent anonymously, with its prompt version', async () => {
    const fetch = vi.fn(async (url: string) => (url.endsWith('/agent/fit-check') ? json({ ...RESULT, prompt_version: '3' }) : new Response(null, { status: 204 })))
    vi.stubGlobal('fetch', fetch)
    renderCheck()
    await clickCheck()

    await userEvent.click(await screen.findByRole('button', { name: 'Yes' }))

    expect(screen.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true')
    const [url, init] = fetch.mock.calls.at(-1) as unknown as [string, RequestInit]
    expect(url).toBe('/agent/feedback/rating')
    expect(JSON.parse(String(init.body))).toEqual({
      feature: 'fit-check',
      result_key: expect.stringMatching(/^[a-z0-9]{16}$/),
      prompt_version: '3',
      model: RESULT.model,
      rating: 'up',
      reason: null
    })
  })

  test('shows the button as busy while the check runs', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    renderCheck()

    await clickCheck()

    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled()
  })

  test("shows the agent's message and lets you try again", async () => {
    const message = 'Add your skills to your profile or upload your resume first: the check compares them with the job.'
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: message }, 422)))
    renderCheck()

    await clickCheck()

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  test('Try again runs the check again after a busy moment (#355)', async () => {
    const message = 'CodeHired is busy right now. Try again in a minute.'
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(json({ detail: message }, 502))
      .mockResolvedValueOnce(json(RESULT)))
    renderCheck()

    await clickCheck()
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Not a fit')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test('says the check is unavailable when the agent is not running', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 502 })))
    renderCheck()

    await clickCheck()

    expect(await screen.findByRole('alert')).toHaveTextContent("The fit check isn't available right now")
  })

  test('a session that ended signs out and shows the sign-in link, not an error (#158)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Sign in to check how well this job fits you.' }, 401)))
    renderCheck()

    await clickCheck()

    expect(await screen.findByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?next=%2Fjobs%2Fjob-1')
    expect(useAuthStore.getState().user).toBeNull()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  test('asks a signed-out visitor to sign in, and calls nothing', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    renderCheck()

    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?next=%2Fjobs%2Fjob-1')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('an empty preview says why there is no score, without a rating for an AI that read nothing (#359)', async () => {
    const reasons = ['No fit score: this source shares only a short preview.', 'For a full check, paste it on this page.'] as const
    vi.stubGlobal('fetch', vi.fn(async () => json({ ...RESULT, verdict: 'possible', verdict_label: 'Too little to score', score: null, reasons, findings: [], matched_skills: [], missing_skills: [], not_stated: [], model: '', read_from: 'preview', nothing_to_compare: true })))
    renderCheck()
    await clickCheck()

    expect(await screen.findByText(reasons[0])).toBeInTheDocument()
    expect(screen.getByText(reasons[1])).toBeInTheDocument()
    expect(screen.getByText(/No AI was used/)).toBeInTheDocument()
    expect(screen.queryByText('Was this check right?')).toBeNull()
  })

  test('says what it read when that was not the whole posting of the source (#359)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ ...RESULT, read_from: 'preview' })))
    const { unmount } = renderCheck()
    await clickCheck()
    expect(await screen.findByText(/read only the short preview/)).toBeInTheDocument()
    unmount()

    vi.stubGlobal('fetch', vi.fn(async () => json({ ...RESULT, read_from: 'pasted' })))
    renderCheck()
    await clickCheck()
    expect(await screen.findByText('This check read the text you pasted.')).toBeInTheDocument()
  })
})
