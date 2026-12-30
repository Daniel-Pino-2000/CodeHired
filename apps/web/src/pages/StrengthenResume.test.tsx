import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ReviewedResume, User } from '@codehired/shared/api'
import type { StrengthenQuestions, Strengthening } from '../services/agent.ts'
import { useAuthStore } from '../store/authStore.ts'
import { buildDocument, type PlainDocument } from '../utils/documents.ts'
import StrengthenResumePage from './StrengthenResume.tsx'

// The files themselves are tested in utils/documents.test.ts
vi.mock('../utils/documents.ts', () => ({
  buildDocument: vi.fn(async () => new Blob(['file'])),
  saveFile: vi.fn()
}))

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const TARGETS: StrengthenQuestions['targets'] = {
  jobs: [
    { id: 'job-1', title: 'Backend Engineer', company: 'Acme', level: 'mid' },
    { id: 'job-2', title: 'Platform Engineer', company: 'Globex', level: 'senior' },
    { id: 'job-3', title: 'Python Developer', company: 'Umbrella', level: 'mid' }
  ],
  demand: [
    { topic: 'python', label: 'Python', jobs: 3, found_in: ['Backend Engineer at Initech, 2020 - 2024'], answered: false },
    { topic: 'kafka', label: 'Kafka', jobs: 3, found_in: [], answered: false },
    { topic: 'kubernetes', label: 'Kubernetes', jobs: 2, found_in: [], answered: false },
    { topic: 'rust', label: 'Rust', jobs: 1, found_in: [], answered: false }
  ]
}

const QUESTIONS: StrengthenQuestions = {
  targets: TARGETS,
  questions: [
    { topic: 'kafka', label: 'Kafka', question: "3 of your 3 top recommended jobs ask for Kafka, and your resume doesn't mention it. Have you used it? If so, where and how?", quote: null, required: true, answer: null },
    { topic: 'kubernetes', label: 'Kubernetes', question: "2 of your 3 top recommended jobs ask for Kubernetes, and your resume doesn't mention it. Have you used it? If so, where and how?", quote: null, required: true, answer: null }
  ]
}

const REVIEWED: ReviewedResume = {
  uploadedAt: 'x',
  reviewedAt: '2026-12-08T00:00:00Z',
  resume: {
    name: 'Ada Lovelace',
    headline: '',
    summary: [],
    experience: [{
      id: 'r1',
      title: 'Backend Engineer',
      company: 'Initech',
      location: '',
      start: '2020',
      end: '2024',
      bullets: [{ id: 'b1', text: 'Built Python APIs on AWS' }]
    }],
    education: [],
    skills: ['AWS', 'Python'],
    sections: []
  }
}

const RESULT: Strengthening = {
  targets: { ...TARGETS, demand: TARGETS.demand.map((d) => (d.topic === 'kafka' ? { ...d, answered: true } : d)) },
  suggestions: [
    { id: 'S1', kind: 'add', sources: ['A1'], replaces: '', after: 'r1', text: 'Ran Kafka consumers at Initech', skills: [], why: '3 of your 3 target jobs ask for Kafka.' },
    { id: 'S2', kind: 'skills', sources: ['k1', 'A1'], replaces: 'k1', after: '', text: 'Skills: Python, Kafka, AWS', skills: ['Python', 'Kafka', 'AWS'], why: 'What they ask for first.' }
  ],
  removed: [{ part: 'suggestion', text: 'Skills: Rust', reason: "Not in your resume or answers: the skill 'Rust'.", by: 'code' }],
  sources: [
    { id: 'r1', kind: 'resume', text: 'Backend Engineer at Initech, 2020 - 2024' },
    { id: 'k1', kind: 'resume', text: 'Skills: AWS, Python' },
    { id: 'A1', kind: 'answer', text: 'Kafka: Ran consumers at Initech' }
  ],
  resume_reviewed_at: REVIEWED.reviewedAt,
  answers_used: 1,
  model: 'scripted',
  prompt_version: '1',
  generated_at: '2026-12-16T00:00:00+00:00'
}

const RESUME_TEXT = 'Ada Lovelace\nada@example.com\nBackend Engineer, Initech, 2020 - 2024\n- Built Python APIs on AWS'

const json = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status })

const renderPage = () => render(<MemoryRouter initialEntries={['/profile/strengthen']}><StrengthenResumePage /></MemoryRouter>)

describe('StrengthenResumePage', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  test('shows what the target jobs ask for, asks the gap questions, then the strengthened resume', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return json({ topic: 'kafka', question: 'q', answer: 'a', updatedAt: 'x' })
      if (url.endsWith('/agent/strengthen/questions')) return json(QUESTIONS)
      if (url.endsWith('/agent/strengthen')) return json(RESULT)
      if (url.endsWith('/me/resume/structured')) return json(REVIEWED)
      if (url.endsWith('/me/resume/text')) return json({ fileName: 'cv.pdf', uploadedAt: 'x', text: RESUME_TEXT, truncated: false })
      return json(null, 404)
    })
    vi.stubGlobal('fetch', fetch)
    renderPage()

    // Read on arrival: no click, no model call
    const demand = await screen.findByRole('heading', { name: 'What your top 3 recommended jobs ask for' })
    const list = within(demand.closest('section')!)
    expect(list.getByText('On your resume: Backend Engineer at Initech, 2020 - 2024')).toBeInTheDocument()
    expect(list.getAllByText('Not on your resume')).toHaveLength(2)
    // Asked for by one job of three: one line, not a row
    expect(list.getByText('Fewer of them ask for Rust.')).toBeInTheDocument()
    expect(list.getByRole('link', { name: 'Platform Engineer' })).toHaveAttribute('href', '/jobs/job-2')

    await userEvent.type(screen.getByRole('textbox', { name: /ask for Kafka/ }), 'Ran consumers at Initech')
    await userEvent.click(screen.getByRole('button', { name: 'Strengthen my resume' }))

    expect(await screen.findByRole('heading', { name: 'Your strengthened resume' })).toBeInTheDocument()
    expect(await screen.findAllByText('Ran Kafka consumers at Initech')).not.toHaveLength(0)
    // Kafka is answered now; Rust is in one job of three: only Kubernetes is a gap worth learning
    const gaps = within(screen.getByRole('heading', { name: 'Gaps worth learning' }).closest('section')!)
    expect(gaps.getByText('Kubernetes')).toBeInTheDocument()
    expect(gaps.queryByText('Kafka')).not.toBeInTheDocument()
    expect(gaps.queryByText('Rust')).not.toBeInTheDocument()
    expect(screen.getByText('Removed by the checks (1)')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Download this resume as DOCX' }))
    const document = vi.mocked(buildDocument).mock.calls.at(0)?.at(1) as PlainDocument
    expect(document.paragraphs.some((p) => (typeof p === 'string' ? p : p.text).endsWith('Ran Kafka consumers at Initech'))).toBe(true)

    const calls = fetch.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url).replace(/^.*?(\/(agent|me)\/)/, '$1')}`)
    expect(calls.slice(0, 3)).toEqual([
      'POST /agent/strengthen/questions',
      'PUT /me/resume/facts/kafka',
      'POST /agent/strengthen'
    ])
    // The download recorded what happened to each suggestion, as strengthening's (#234)
    const feedback = fetch.mock.calls.find(([url]) => String(url).endsWith('/agent/feedback/outcomes'))
    expect(JSON.parse(String(feedback?.[1]?.body))).toMatchObject({ feature: 'strengthen', scope: 'resume' })
    expect(screen.getByRole('group', { name: 'Was this useful?' })).toBeInTheDocument()
  })

  test('says plainly that nothing needs changing (#393)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/agent/strengthen/questions')) return json(QUESTIONS)
      if (url.endsWith('/agent/strengthen')) return json({ ...RESULT, suggestions: [], removed: [] })
      if (url.endsWith('/me/resume/structured')) return json(REVIEWED)
      if (url.endsWith('/me/resume/text')) return json({ fileName: 'cv.pdf', uploadedAt: 'x', text: RESUME_TEXT, truncated: false })
      return json(null, 404)
    }))
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Strengthen my resume' }))

    expect(await screen.findByText(/Your resume needs no changes for your target jobs: no new wording was clearly better than your own lines/)).toBeInTheDocument()
  })

  test("shows the agent's message with a way to fix it when the profile has no skills", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Add your skills to your profile first.' }, 422)))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Add your skills to your profile first.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Edit your profile' })).toHaveAttribute('href', '/profile')
  })
})
