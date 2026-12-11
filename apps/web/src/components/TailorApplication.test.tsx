import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { User } from '@codehired/shared/api'
import type { GapQuestions, Tailoring } from '../services/agent.ts'
import { useAuthStore } from '../store/authStore.ts'
import { TailorApplication } from './TailorApplication.tsx'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z' }

const QUESTIONS: GapQuestions = {
  job_id: 'job-1',
  verdict: 'possible',
  verdict_label: 'Possible fit',
  score: 70,
  fit_cached: true,
  questions: [
    {
      topic: 'kafka',
      label: 'Kafka',
      question: "The posting asks for Kafka, and your resume doesn't mention it. Have you used it? If so, where and how?",
      quote: 'Experience with Kafka is required.',
      required: true,
      answer: null
    },
    {
      topic: 'graphql',
      label: 'GraphQL',
      question: "The posting lists as a plus GraphQL, and your resume doesn't mention it. Have you used it? If so, where and how?",
      quote: null,
      required: false,
      answer: 'Old answer'
    }
  ]
}

const RESULT: Tailoring = {
  job_id: 'job-1',
  greeting: 'Dear Hiring Manager,',
  cover_letter: [{ text: 'At Initech I built Python APIs on AWS.', sources: ['L2', 'A1'] }],
  closing: 'Sincerely,',
  suggestions: [{ id: 'S1', sources: ['L3'], text: 'Built Python REST APIs on AWS', why: 'The posting asks for APIs.' }],
  removed: [{ part: 'cover_letter', text: 'I led a team of 12.', reason: "Not in your resume or answers: the number '12'.", by: 'code' }],
  sources: [
    { id: 'L2', kind: 'resume', text: 'Backend Engineer, Initech, 2020 - 2024' },
    { id: 'L3', kind: 'resume', text: '- Built Python APIs on AWS' },
    { id: 'A1', kind: 'answer', text: 'Kafka: Ran consumers at Initech' }
  ],
  answers_used: 1,
  model: 'scripted',
  prompt_version: '1',
  generated_at: '2026-12-09T00:00:00+00:00'
}

const json = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status })

const renderPanel = () => render(<MemoryRouter initialEntries={['/jobs/job-1']}><TailorApplication jobId='job-1' /></MemoryRouter>)

describe('TailorApplication', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => { vi.unstubAllGlobals() })

  test('asks the gap questions, saves the answers, then shows the letter with its sources', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/agent/tailor/questions')) return json(QUESTIONS)
      if (url.endsWith('/agent/tailor')) return json(RESULT)
      if (url.includes('/me/resume/facts/') && init?.method === 'DELETE') return json(null, 204)
      return json({ topic: 'kafka', question: 'q', answer: 'a', updatedAt: 'x' })
    })
    vi.stubGlobal('fetch', fetch)
    renderPanel()

    await userEvent.click(screen.getByRole('button', { name: 'Tailor my application' }))
    const kafka = await screen.findByRole('textbox', { name: /asks for Kafka/ })
    expect(screen.getByText('“Experience with Kafka is required.”')).toBeInTheDocument()
    await userEvent.type(kafka, 'Ran consumers at Initech')
    await userEvent.clear(screen.getByRole('textbox', { name: /GraphQL/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Write my cover letter' }))

    expect(await screen.findByText('At Initech I built Python APIs on AWS.')).toBeInTheDocument()
    expect(screen.getByText('Built Python REST APIs on AWS')).toBeInTheDocument()
    expect(screen.getByText('Backend Engineer, Initech, 2020 - 2024')).toBeInTheDocument()
    expect(screen.getByText('Removed by the checks (1)')).toBeInTheDocument()

    const calls = fetch.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url).replace(/^.*?(\/(agent|me)\/)/, '$1')}`)
    expect(calls).toEqual([
      'POST /agent/tailor/questions',
      'PUT /me/resume/facts/kafka',
      'DELETE /me/resume/facts/graphql',
      'POST /agent/tailor'
    ])
    const put = fetch.mock.calls.at(1)?.at(1) as RequestInit | undefined
    expect(JSON.parse(String(put?.body))).toEqual({ question: QUESTIONS.questions.at(0)?.question, answer: 'Ran consumers at Initech' })
  })

  test("shows the agent's message when there is no resume", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Upload your resume on your profile first.' }, 422)))
    renderPanel()

    await userEvent.click(screen.getByRole('button', { name: 'Tailor my application' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Upload your resume on your profile first.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  test('signed out, links to sign in', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    renderPanel()
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
