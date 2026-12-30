import { cleanup, act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Suspense, use } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ReviewedResume, User } from '@codehired/shared/api'
import type { GapQuestions, Tailoring } from '../services/agent.ts'
import { useAuthStore } from '../store/authStore.ts'
import { buildDocument, saveFile } from '../utils/documents.ts'
import { TailorApplication } from './TailorApplication.tsx'

// The files themselves are tested in utils/documents.test.ts
vi.mock('../utils/documents.ts', () => ({
  buildDocument: vi.fn(async () => new Blob(['file'])),
  saveFile: vi.fn()
}))

// A promise that never settles: a component that `use`s it stays suspended
const NEVER = new Promise<never>(() => {})

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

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
  suggestions: [{ id: 'S1', kind: 'replace', sources: ['L3'], replaces: 'L3', after: '', text: 'Built Python REST APIs on AWS', skills: [], why: 'The posting asks for APIs.' }],
  removed: [{ part: 'cover_letter', text: 'I led a team of 12.', reason: "Not in your resume or answers: the number '12'.", by: 'code' }],
  sources: [
    { id: 'L2', kind: 'resume', text: 'Backend Engineer, Initech, 2020 - 2024' },
    { id: 'L3', kind: 'resume', text: '- Built Python APIs on AWS' },
    { id: 'A1', kind: 'answer', text: 'Kafka: Ran consumers at Initech' }
  ],
  resume_reviewed_at: null,
  answers_used: 1,
  model: 'scripted',
  prompt_version: '1',
  generated_at: '2026-12-09T00:00:00+00:00'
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
      bullets: [{ id: 'b1', text: 'Built Python APIs on AWS' }, { id: 'b2', text: 'Ran the deploys' }]
    }],
    education: [],
    skills: ['AWS'],
    sections: []
  }
}

const STRUCTURED_RESULT: Tailoring = {
  ...RESULT,
  cover_letter: [{ text: 'At Initech I built Python APIs on AWS.', sources: ['b1', 'r1'] }],
  suggestions: [
    { id: 'S1', kind: 'replace', sources: ['b1', 'r1'], replaces: 'b1', after: '', text: 'Built Python REST APIs on AWS', skills: [], why: 'The posting asks for APIs.' },
    { id: 'S2', kind: 'add', sources: ['A1'], replaces: '', after: 'r1', text: 'Ran Kafka consumers at Initech', skills: [], why: 'The posting asks for Kafka.' },
    { id: 'S3', kind: 'skills', sources: ['k1', 'b1', 'A1'], replaces: 'k1', after: '', text: 'Skills: Python, Kafka, AWS', skills: ['Python', 'Kafka', 'AWS'], why: 'Kafka first.' }
  ],
  sources: [
    { id: 'r1', kind: 'resume', text: 'Backend Engineer at Initech, 2020 - 2024' },
    { id: 'b1', kind: 'resume', text: 'Built Python APIs on AWS' },
    { id: 'A1', kind: 'answer', text: 'Kafka: Ran consumers at Initech' }
  ],
  resume_reviewed_at: REVIEWED.reviewedAt
}

const RESUME_TEXT = 'Ada Lovelace\n\nBackend Engineer, Initech, 2020 - 2024\n- Built Python APIs on AWS\n- Ran the deploys'

const json = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status })

// A paragraph that reads `text`, though the diff marks some of its words
const reads = (text: string) => (_: string, element: Element | null) => element?.tagName === 'P' && element.textContent === text

// The row of the tailored resume whose tailored side reads `text`
const row = (text: string) => {
  const found = screen.getAllByRole('listitem').find((item) => item.querySelector('p')?.textContent === text)
  if (!found) throw new Error(`no row reading ${text}`)
  return found
}

const renderPanel = () => render(<MemoryRouter initialEntries={['/jobs/job-1']}><TailorApplication jobId='job-1' /></MemoryRouter>)

describe('TailorApplication', () => {
  beforeEach(() => { useAuthStore.setState({ user: USER, status: 'ready' }) })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  test('asks the gap questions, saves the answers, then shows the letter with its sources', async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/agent/tailor/questions')) return json(QUESTIONS)
      if (url.endsWith('/agent/tailor')) return json(RESULT)
      if (url.includes('/me/resume/facts/') && init?.method === 'DELETE') return json(null, 204)
      if (url.endsWith('/me/resume/text')) return json({ fileName: 'cv.pdf', uploadedAt: 'x', text: RESUME_TEXT, truncated: false })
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
    expect(await screen.findByText(reads('- Built Python REST APIs on AWS'))).toBeInTheDocument()
    expect(screen.getAllByText('Backend Engineer, Initech, 2020 - 2024').length).toBeGreaterThan(0)
    expect(screen.getByText('Removed by the checks (1)')).toBeInTheDocument()

    const calls = fetch.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url).replace(/^.*?(\/(agent|me)\/)/, '$1')}`)
    expect(calls).toEqual([
      'POST /agent/tailor/questions',
      'PUT /me/resume/facts/kafka',
      'DELETE /me/resume/facts/graphql',
      'POST /agent/tailor',
      // The resume it was written from, for the full tailored resume
      'GET /me/resume/text'
    ])
    const put = fetch.mock.calls.at(1)?.at(1) as RequestInit | undefined
    expect(JSON.parse(String(put?.body))).toEqual({ question: QUESTIONS.questions.at(0)?.question, answer: 'Ran consumers at Initech' })
  })

  test('a session that ended signs out and shows the sign-in link (#158)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Sign in to tailor your application.' }, 401)))
    renderPanel()

    await userEvent.click(screen.getByRole('button', { name: 'Tailor my application' }))

    expect(await screen.findByRole('link', { name: 'Sign in' })).toBeInTheDocument()
    expect(useAuthStore.getState().user).toBeNull()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test("shows the agent's message when there is no resume", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Upload your resume on your profile first.' }, 422)))
    renderPanel()

    await userEvent.click(screen.getByRole('button', { name: 'Tailor my application' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Upload your resume on your profile first.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  async function showResult (resumeText: string | null = RESUME_TEXT, result: Tailoring = RESULT, reviewed: ReviewedResume | null = null) {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/agent/tailor/questions')) return json({ ...QUESTIONS, questions: [] })
      if (url.endsWith('/agent/tailor')) return json(result)
      if (url.endsWith('/me/resume/structured')) return reviewed ? json(reviewed) : json({ error: 'Not reviewed' }, 404)
      if (url.endsWith('/me/resume/text')) {
        return resumeText === null
          ? json({ error: 'No resume file' }, 404)
          : json({ fileName: 'cv.pdf', uploadedAt: 'x', text: resumeText, truncated: false })
      }
      return json(null, 404)
    })
    vi.stubGlobal('fetch', fetch)
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'Tailor my application' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Write my cover letter' }))
    await screen.findByText('At Initech I built Python APIs on AWS.')
    return fetch
  }

  test('says whether nothing needs changing or the checks removed every change (#318, #393)', async () => {
    const needsNone = /Your resume needs no changes for this job: no new wording was clearly better than your own lines/
    await showResult(RESUME_TEXT, { ...RESULT, suggestions: [], removed: [] })
    expect(screen.getByText(needsNone)).toBeInTheDocument()
    cleanup()

    // A change that says less than the user's own line: the line stays, and the page shows both
    const worse: Tailoring['removed'][number] = { part: 'suggestion', text: 'Built Python APIs', reason: 'It leaves out "on AWS". Your own line stays.', by: 'code', own_line_better: true }
    await showResult(RESUME_TEXT, { ...RESULT, suggestions: [], removed: [worse] })
    expect(screen.getByText(needsNone)).toBeInTheDocument()
    expect(screen.getByText('Built Python APIs')).toBeInTheDocument()
    expect(screen.getByText(worse.reason)).toBeInTheDocument()
    cleanup()

    const untrue: Tailoring['removed'] = [{ part: 'suggestion', text: 'Led the platform team', reason: 'x', by: 'code' }]
    await showResult(RESUME_TEXT, { ...RESULT, suggestions: [], removed: untrue })
    expect(screen.getByText(/No change to your resume passed the checks/)).toBeInTheDocument()
  })

  test('what the letter says about the job shows the posting line it came from (#349)', async () => {
    await showResult(RESUME_TEXT, {
      ...RESULT,
      cover_letter: [
        { text: 'At Initech I built Python APIs on AWS.', sources: ['L2'], posting: ['You will own our billing APIs.'] },
        { text: 'Acme builds billing software.', sources: [], posting: ['We build billing software for clinics.'] }
      ]
    })

    const mixed = (await screen.findByText('From your resume, and the job posting')).closest('details')
    expect(mixed).toHaveTextContent('Backend Engineer, Initech, 2020 - 2024')
    expect(mixed).toHaveTextContent('PostingYou will own our billing APIs.')
    expect(screen.getByText('From the job posting').closest('details')).toHaveTextContent('We build billing software for clinics.')
  })

  test('downloads the cover letter as DOCX and PDF', async () => {
    await showResult()

    await userEvent.click(screen.getByRole('button', { name: 'Download the letter as DOCX' }))
    await userEvent.click(screen.getByRole('button', { name: 'Download the letter as PDF' }))

    const letter = { title: 'Cover letter', paragraphs: ['Dear Hiring Manager,', 'At Initech I built Python APIs on AWS.', 'Sincerely,\nAda Lovelace'] }
    expect(vi.mocked(buildDocument).mock.calls).toEqual([['docx', letter], ['pdf', letter]])
    expect(vi.mocked(saveFile).mock.calls.map(([, name]) => name)).toEqual(['cover-letter.docx', 'cover-letter.pdf'])
  })

  // #346: the model never gets the name, so the page signs the letter with the tailored resume's
  const letterEnd = async () => {
    const button = screen.getByRole('button', { name: 'Copy letter' })
    await waitFor(() => { expect(button).toBeEnabled() })
    const writeText = vi.fn<Clipboard['writeText']>(async () => {})
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }))
    await userEvent.click(button)
    const copied = String(writeText.mock.calls.at(-1)?.[0])
    expect(screen.getByText(/^Sincerely,/).textContent).toBe(copied.split('\n\n').at(-1))
    return copied.split('\n\n').at(-1)
  }

  test.each([
    ["the file's first line", 'Ada Lovelace | ada@example.com', RESULT, null, 'Sincerely,\nAda Lovelace'],
    ['a first line that is a job title', 'Backend Engineer', RESULT, null, 'Sincerely,'],
    ['the reviewed name', 'Backend Engineer', STRUCTURED_RESULT, REVIEWED, 'Sincerely,\nAda Lovelace'],
    ['a reviewed resume with no name', 'Ada Lovelace', STRUCTURED_RESULT, { ...REVIEWED, resume: { ...REVIEWED.resume, name: '' } }, 'Sincerely,']
  ])('signs the letter on the page and in the copy: %s', async (_name, first, result, reviewed, end) => {
    const fetch = await showResult(RESUME_TEXT.replace('Ada Lovelace', first), result, reviewed)
    expect(await letterEnd()).toBe(end)
    // The name goes nowhere: not to the agent, not with the feedback
    const sent = fetch.mock.calls.map((call) => JSON.stringify(call))
    expect(sent.join()).not.toContain('Lovelace')
  })

  test('a letter whose resume changed since is not signed, and can still be copied', async () => {
    await showResult(null)
    expect(await letterEnd()).toBe('Sincerely,')
  })

  test("the letter isn't taken before the resume that signs it is in", async () => {
    let arrive = () => {}
    const waiting = new Promise<void>((resolve) => { arrive = resolve })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/agent/tailor/questions')) return json({ ...QUESTIONS, questions: [] })
      if (url.endsWith('/agent/tailor')) return json(RESULT)
      await waiting
      return json({ fileName: 'cv.pdf', uploadedAt: 'x', text: RESUME_TEXT, truncated: false })
    }))
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'Tailor my application' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Write my cover letter' }))
    expect(await screen.findByRole('button', { name: 'Copy letter' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Download the letter as PDF' })).toBeDisabled()

    arrive()
    expect(await letterEnd()).toBe('Sincerely,\nAda Lovelace')
  })

  test('shows the full tailored resume with every change in place, and downloads what it shows', async () => {
    const fetch = await showResult()
    const changed = row('- Built Python REST APIs on AWS')
    expect(within(changed).getByText('Reworded, checked')).toBeInTheDocument()
    expect(within(changed).getByText('REST')).toContainHTML('ins')
    expect(within(changed).getByText('- Built Python APIs on AWS', { exact: false })).toBeInTheDocument()

    await userEvent.click(await screen.findByRole('button', { name: 'Download this resume as PDF' }))

    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/me/resume/text'))).toHaveLength(1)
    expect(buildDocument).toHaveBeenCalledWith('pdf', {
      title: 'Resume',
      paragraphs: ['Ada Lovelace', '', 'Backend Engineer, Initech, 2020 - 2024', '- Built Python REST APIs on AWS', '- Ran the deploys']
    })
    expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'resume-tailored.pdf')
  })

  test("a change undone, a line edited and one removed: the download is the user's version", async () => {
    await showResult()
    await userEvent.click(within(row('- Built Python REST APIs on AWS')).getByRole('button', { name: 'Keep my original' }))
    expect(within(row('- Built Python APIs on AWS')).getByText('Suggestion not used')).toBeInTheDocument()

    await userEvent.click(within(row('- Ran the deploys')).getByRole('button', { name: 'Edit' }))
    const field = screen.getByRole('textbox', { name: 'Edit this line' })
    await userEvent.clear(field)
    await userEvent.type(field, '- Ran the weekly deploys')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(within(row('- Ran the weekly deploys')).getByText('Your edit, not checked')).toBeInTheDocument()

    await userEvent.click(within(row('Ada Lovelace')).getByRole('button', { name: 'Remove' }))
    await userEvent.click(screen.getByRole('button', { name: 'Download this resume as DOCX' }))

    expect(buildDocument).toHaveBeenCalledWith('docx', {
      title: 'Resume',
      paragraphs: ['Backend Engineer, Initech, 2020 - 2024', '- Built Python APIs on AWS', '- Ran the weekly deploys']
    })
  })

  test('from the file\'s lines, suggests reviewing the resume', async () => {
    await showResult()
    expect(screen.getByRole('link', { name: 'Review how CodeHired reads your resume' })).toHaveAttribute('href', '/profile/resume')
  })

  test('from the reviewed resume: new lines, the skills list and lines of the user\'s own', async () => {
    const fetch = await showResult(`Ada Lovelace\nada@example.com\n${RESUME_TEXT}`, STRUCTURED_RESULT, REVIEWED)
    expect(screen.queryByRole('link', { name: 'Review how CodeHired reads your resume' })).not.toBeInTheDocument()
    expect(await screen.findByText('New line, checked')).toBeInTheDocument()
    expect(within(row('Python, Kafka, AWS')).getByText('Skills list, checked')).toBeInTheDocument()
    expect(screen.getAllByText('Your answer').length).toBeGreaterThan(0)

    await userEvent.click(screen.getByRole('button', { name: '+ Add a line under Backend Engineer' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Edit this line' }), 'Mentored two interns')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(within(row('Mentored two interns')).getByText('Your line, not checked')).toBeInTheDocument()
    expect(screen.getByText('3 checked changes in place, 1 line of your own')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('checkbox', { name: 'Show changes only' }))
    expect(screen.queryByText('Ran the deploys')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Show changes only' }))

    await userEvent.click(screen.getByRole('button', { name: 'Download this resume as DOCX' }))

    expect(fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([expect.stringMatching(/\/me\/resume\/structured$/)]))
    expect(buildDocument).toHaveBeenCalledWith('docx', {
      title: 'Resume',
      paragraphs: [
        { text: 'Ada Lovelace', kind: 'name' },
        'ada@example.com',
        '',
        { text: 'Experience', kind: 'section' },
        { text: 'Backend Engineer | Initech | 2020 – 2024', kind: 'entry' },
        '• Built Python REST APIs on AWS',
        '• Ran the deploys',
        '• Ran Kafka consumers at Initech',
        '• Mentored two interns',
        '',
        { text: 'Skills', kind: 'section' },
        'Python, Kafka, AWS'
      ]
    })
  })

  test('edits the letter in place and downloads the edit, shown as not checked', async () => {
    await showResult()
    await userEvent.click(screen.getByRole('button', { name: 'Edit the letter' }))
    const paragraph = screen.getByRole('textbox', { name: 'Paragraph 1' })
    await userEvent.clear(paragraph)
    await userEvent.type(paragraph, 'At Initech I built APIs.')
    await userEvent.click(screen.getByRole('button', { name: 'Done editing' }))

    expect(screen.getByText('Your edit, not checked.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Download the letter with your edits as PDF' }))
    expect(buildDocument).toHaveBeenCalledWith('pdf', { title: 'Cover letter', paragraphs: ['Dear Hiring Manager,', 'At Initech I built APIs.', 'Sincerely,\nAda Lovelace'] })

    await userEvent.click(screen.getByRole('button', { name: 'Undo my edit' }))
    expect(screen.getByText('At Initech I built Python APIs on AWS.')).toBeInTheDocument()
  })

  test("won't show a resume reviewed again since the result was written", async () => {
    await showResult(RESUME_TEXT, STRUCTURED_RESULT, { ...REVIEWED, reviewedAt: '2026-12-10T00:00:00Z' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Your resume changed since this was written.')
    expect(screen.queryByRole('button', { name: /Download this resume/ })).not.toBeInTheDocument()
  })

  test("won't show a resume that changed since the result was written", async () => {
    await showResult('Grace Hopper\nCompiler Engineer, Remington Rand\n- Wrote the A-0 compiler')
    expect(await screen.findByRole('alert')).toHaveTextContent('Your resume changed since this was written.')
    expect(screen.queryByRole('button', { name: /Download this resume/ })).not.toBeInTheDocument()
  })

  test("won't show a resume that was removed", async () => {
    await showResult(null)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your resume changed since this was written.')
  })

  test('opened from a tracked application, starts at once, once, and brings the panel into view', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/agent/tailor/questions')) return json(QUESTIONS)
      return json(null, 500)
    })
    vi.stubGlobal('fetch', fetch)
    // jsdom has no scrolling
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    let state: unknown
    function State () {
      state = useLocation().state
      return null
    }
    render(
      <MemoryRouter initialEntries={[{ pathname: '/jobs/job-1', state: { from: '/applications', tailor: true } }]}>
        <TailorApplication jobId='job-1' />
        <State />
      </MemoryRouter>
    )

    expect(await screen.findByRole('textbox', { name: /asks for Kafka/ })).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: 'Tailor my application' })).toHaveFocus()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    // The entry forgets the request (a reload doesn't start it again) and keeps where it came from.
    // The router replaces the history entry at once but shows the new location in a transition
    // (#210), so the page catches up a moment later.
    await waitFor(() => expect(state).toEqual({ from: '/applications' }))
  })

  test("opened from a tracked application, a failed start isn't tried again while the router catches up", async () => {
    // Fails after a moment, as a real request does, so the page shows it asking first
    const fetch = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return json({ detail: 'Upload your resume on your profile first.' }, 422)
    })
    vi.stubGlobal('fetch', fetch)
    Element.prototype.scrollIntoView = vi.fn()
    // Holds the router's transition to the cleared entry, as a busy page can (#210): the page keeps
    // showing the entry that asks to start
    function Hold () {
      if ((useLocation().state as { tailor?: boolean } | null)?.tailor !== true) use(NEVER)
      return null
    }
    render(
      <MemoryRouter initialEntries={[{ pathname: '/jobs/job-1', state: { from: '/applications', tailor: true } }]}>
        <Suspense fallback={null}>
          <TailorApplication jobId='job-1' />
          <Hold />
        </Suspense>
      </MemoryRouter>
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('Upload your resume on your profile first.')
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  test('opened without the request, waits for the button', () => {
    vi.stubGlobal('fetch', vi.fn())
    renderPanel()
    expect(screen.getByRole('button', { name: 'Tailor my application' })).toBeEnabled()
    expect(fetch).not.toHaveBeenCalled()
  })

  // What the user did with the suggestions (#234): names and numbers only, never blocking

  // The bodies the page sent to POST /agent/feedback/<path>
  const feedbackSent = (fetch: ReturnType<typeof vi.fn>, path: string) => fetch.mock.calls
    .filter(([url]) => String(url).endsWith(`/agent/feedback/${path}`))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>)

  test('a download records each suggestion as kept, edited or rejected, with no text and no user', async () => {
    const fetch = await showResult(`Ada Lovelace\nada@example.com\n${RESUME_TEXT}`, STRUCTURED_RESULT, REVIEWED)
    // S1 edited, S2 turned down, S3 (the skills list) kept
    await userEvent.click(within(row('Built Python REST APIs on AWS')).getByRole('button', { name: 'Edit' }))
    const field = screen.getByRole('textbox', { name: 'Edit this line' })
    await userEvent.clear(field)
    await userEvent.type(field, 'Built Python REST APIs on AWS Lambda')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    await userEvent.click(within(row('Ran Kafka consumers at Initech')).getByRole('button', { name: "Don't add it" }))

    await userEvent.click(screen.getByRole('button', { name: 'Download this resume as PDF' }))

    const [sent] = feedbackSent(fetch, 'outcomes')
    expect(sent).toEqual({
      feature: 'tailor',
      result_key: expect.stringMatching(/^[a-z0-9]{16}$/),
      prompt_version: '1',
      model: 'scripted',
      scope: 'resume',
      outcomes: [
        { part: 'replace', outcome: 'edited', edit_distance: 7 },
        { part: 'add', outcome: 'rejected', edit_distance: null },
        { part: 'skills', outcome: 'kept', edit_distance: null }
      ]
    })
    // The privacy line: nothing the user or the model wrote, nothing that says who they are
    const raw = (fetch.mock.calls as unknown as [string, RequestInit][])
      .filter(([url]) => url.includes('/agent/feedback/')).map(([, init]) => String(init.body)).join('\n')
    for (const text of ['Initech', 'Python', 'Kafka', 'Lambda', 'Ada', 'ada@example.com', 'Lovelace', 'deploys']) {
      expect(raw).not.toContain(text)
    }
    expect(raw).not.toMatch(/user|email|name"/)
    expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'resume-tailored.pdf')
  })

  test('the letter is recorded paragraph by paragraph when downloaded, and a later download replaces it', async () => {
    const fetch = await showResult()
    await userEvent.click(screen.getByRole('button', { name: 'Download the letter as DOCX' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit the letter' }))
    const paragraph = screen.getByRole('textbox', { name: 'Paragraph 1' })
    await userEvent.clear(paragraph)
    await userEvent.type(paragraph, 'At Initech I built APIs.')
    await userEvent.click(screen.getByRole('button', { name: 'Download the letter with your edits as PDF' }))

    const sent = feedbackSent(fetch, 'outcomes')
    expect(sent.map((body) => [body.scope, body.outcomes])).toEqual([
      ['letter', [{ part: 'paragraph', outcome: 'kept', edit_distance: null }]],
      ['letter', [{ part: 'paragraph', outcome: 'edited', edit_distance: 14 }]]
    ])
    // One result, one key: the agent replaces the first snapshot with the second
    expect(sent[0]?.result_key).toBe(sent[1]?.result_key)
  })

  test('changing the answers records the letter as written again', async () => {
    const fetch = await showResult()
    await userEvent.click(screen.getByRole('button', { name: 'Change my answers' }))
    expect(feedbackSent(fetch, 'regenerated')).toEqual([expect.objectContaining({ feature: 'tailor', prompt_version: '1' })])
  })

  test('a thumb down with a reason, sent as the choice only', async () => {
    const fetch = await showResult()
    await userEvent.click(screen.getByRole('button', { name: 'No' }))
    await userEvent.click(screen.getByRole('button', { name: 'Invented something' }))
    expect(screen.getByRole('button', { name: 'Invented something' })).toHaveAttribute('aria-pressed', 'true')
    // Pressed again: taken back
    await userEvent.click(screen.getByRole('button', { name: 'No' }))

    expect(feedbackSent(fetch, 'rating').map(({ rating, reason }) => [rating, reason])).toEqual([
      ['down', null],
      ['down', 'invented'],
      [null, null]
    ])
    expect(screen.queryByRole('button', { name: 'Invented something' })).not.toBeInTheDocument()
  })

  test('feedback that fails never stops the download', async () => {
    const fetch = await showResult()
    fetch.mockImplementation(async (url: string) => {
      if (url.includes('/agent/feedback/')) throw new TypeError('Failed to fetch')
      return json(null, 404)
    })
    await userEvent.click(screen.getByRole('button', { name: 'Download the letter as PDF' }))
    expect(saveFile).toHaveBeenCalledWith(expect.any(Blob), 'cover-letter.pdf')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test('signed out, links to sign in', () => {
    useAuthStore.setState({ user: null, status: 'ready' })
    renderPanel()
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
