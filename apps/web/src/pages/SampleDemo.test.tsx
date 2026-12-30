import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { providerName, SAMPLE, sampleDraft } from '../sample/sampleDemo.ts'
import { useAiStatusStore } from '../store/aiStatusStore.ts'
import { useAuthStore } from '../store/authStore.ts'
import SampleDemoPage from './SampleDemo.tsx'

// The files themselves are tested in utils/documents.test.ts
vi.mock('../utils/documents.ts', () => ({
  buildDocument: vi.fn(async () => new Blob(['file'])),
  saveFile: vi.fn()
}))

// The letter's first paragraph, as the page shows it
const FIRST_PARAGRAPH = SAMPLE.tailoring.cover_letter[0]?.text ?? ''

const fetchSpy = vi.fn(async () => { throw new Error('The sample demo must not send a request') })

function renderPage () {
  return render(<MemoryRouter><SampleDemoPage /></MemoryRouter>)
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchSpy)
  useAuthStore.setState({ user: null, status: 'ready' })
})

afterEach(() => {
  vi.unstubAllGlobals()
  fetchSpy.mockClear()
  useAiStatusStore.setState({ paused: false })
})

describe('the saved sample', () => {
  test('is one real run of a named model, with every part the page shows', () => {
    expect(SAMPLE.model).toBe('openai/gpt-oss-120b')
    expect(providerName(SAMPLE.endpoint)).toBe('Groq')
    expect(Number.isNaN(Date.parse(SAMPLE.generatedAt))).toBe(false)
    expect(SAMPLE.fitCheck.findings.length).toBeGreaterThan(0)
    expect(SAMPLE.questions.length).toBeGreaterThan(0)
    expect(SAMPLE.questions.some((q) => q.answer)).toBe(true)
    expect(SAMPLE.tailoring.cover_letter.length).toBeGreaterThan(0)
    expect(SAMPLE.tailoring.suggestions.length).toBeGreaterThan(0)
    // Tailored from the structured resume the sample reviewed, so the editor can show it
    expect(SAMPLE.tailoring.resume_reviewed_at).toBe(SAMPLE.resume.reviewed.reviewedAt)
  })

  test('builds the tailored resume with every checked change in place', () => {
    const lines = sampleDraft().sections.flatMap((s) => s.entries.flatMap((e) => e.lines))
    const changed = lines.filter((line) => line.suggestion)
    expect(changed.length).toBe(SAMPLE.tailoring.suggestions.length)
  })

  test("doesn't ask the reader to complete the sample's profile (#358)", () => {
    renderPage()
    expect(SAMPLE.fitCheck.findings.some((f) => f.needs === 'location')).toBe(true)
    expect(screen.queryByRole('link', { name: /^Add your/ })).not.toBeInTheDocument()
  })

  test("signs the letter with the sample resume's name (#346)", () => {
    renderPage()
    expect(screen.getByText(/^Sincerely,/).textContent).toBe(`Sincerely,\n${SAMPLE.resume.reviewed.resume.name}`)
  })

  test('names the provider by its endpoint', () => {
    expect(providerName('https://api.groq.com/openai/v1/')).toBe('Groq')
    expect(providerName('http://localhost:11434/v1/')).toBe('localhost:11434')
  })
})

describe('SampleDemoPage', () => {
  test('shows the whole flow from the saved results, signed out, without a single request', async () => {
    renderPage()

    expect(screen.getByRole('heading', { level: 1, name: 'See the AI agent on a sample resume' })).toBeInTheDocument()
    const note = screen.getByRole('note')
    expect(note).toHaveTextContent('Saved example')
    expect(note).toHaveTextContent(`${SAMPLE.model} on Groq`)
    expect(note).toHaveTextContent('Nothing on this page calls the model')

    // The inputs: the fictional resume and the real job
    expect(screen.getByText(SAMPLE.job.title)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open it on CodeHired' })).toHaveAttribute('href', `/jobs/${SAMPLE.job.id}`)

    // The fit check, the questions, the letter and the tailored resume
    expect(screen.getByText(SAMPLE.fitCheck.verdict_label)).toBeInTheDocument()
    const questions = screen.getByRole('region', { name: /Gap questions/ })
    expect(within(questions).getAllByRole('listitem')).toHaveLength(SAMPLE.questions.length)
    expect(within(questions).getAllByText('Sample answer')).toHaveLength(SAMPLE.questions.filter((q) => q.answer).length)
    expect(screen.getByText(FIRST_PARAGRAPH)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Your tailored resume' })).toBeInTheDocument()
    expect(screen.queryByText(/Loading your resume/)).not.toBeInTheDocument()
    // No link back to questions the visitor didn't answer
    expect(screen.queryByRole('button', { name: 'Change my answers' })).not.toBeInTheDocument()

    // Signed out, it offers an account
    expect(screen.getByRole('link', { name: 'Create a free account' })).toHaveAttribute('href', '/register')

    // The letter can still be edited and the sources opened, all in the page
    await userEvent.click(screen.getByRole('button', { name: 'Edit the letter' }))
    await userEvent.click(screen.getAllByText(/^From your/)[0]!)

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('works the same while the AI features are paused', () => {
    useAiStatusStore.setState({ paused: true, message: 'The AI assistant is paused.' })
    renderPage()
    expect(screen.getByText(SAMPLE.fitCheck.verdict_label)).toBeInTheDocument()
    expect(screen.getByText(FIRST_PARAGRAPH)).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('points a signed-in visitor to their profile instead', () => {
    useAuthStore.setState({ user: { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }, status: 'ready' })
    renderPage()
    expect(screen.getByRole('link', { name: 'profile' })).toHaveAttribute('href', '/profile')
    expect(screen.queryByRole('link', { name: 'Create a free account' })).not.toBeInTheDocument()
  })
})
