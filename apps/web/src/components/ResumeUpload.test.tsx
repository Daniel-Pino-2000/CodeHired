import { render as renderInDom, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ResumeFile, ResumeStatus } from '@codehired/shared/api'
import { ResumeUpload } from './ResumeUpload.tsx'

const uploadPresigned = vi.hoisted(() => vi.fn())
vi.mock('@vercel/blob/client', () => ({ uploadPresigned }))

const FILE: ResumeFile = {
  fileName: 'Ada Lovelace CV.pdf',
  contentType: 'application/pdf',
  sizeBytes: 182_000,
  uploadedAt: '2026-12-09T10:00:00Z',
  hasText: true,
  suggestedSkills: ['typescript', 'node'],
  suggestedLocation: null,
  reviewedAt: null
}

// It links to the review page
const render = (ui: ReactElement) => renderInDom(<MemoryRouter>{ui}</MemoryRouter>)

const status = (overrides: Partial<ResumeStatus> = {}): ResumeStatus =>
  ({ uploadsEnabled: true, maxSizeBytes: 5 * 1024 * 1024, file: null, ...overrides })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

// Answers GET /me/resume with `first`, then each later call with the next response
function stubFetch (...responses: Response[]) {
  const fetch = vi.fn(async () => responses.shift() ?? json({ error: 'unexpected' }, 500))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const pdf = (name = 'cv.pdf', size = 1000) => new File([new Uint8Array(size)], name, { type: 'application/pdf' })

describe('ResumeUpload', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    uploadPresigned.mockReset()
  })

  test('says uploads are not set up yet, pointing to the link', async () => {
    stubFetch(json(status({ uploadsEnabled: false })))
    render(<ResumeUpload userId={1} onAddSkills={() => {}} />)

    expect(await screen.findByText("Resume uploads aren't set up yet. Paste a link to your resume below instead.")).toBeInTheDocument()
  })

  test('uploads a PDF straight to the store, then shows it', async () => {
    const fetch = stubFetch(json(status()), json(FILE, 201))
    uploadPresigned.mockResolvedValue({})
    render(<ResumeUpload userId={7} onAddSkills={() => {}} />)

    await screen.findByRole('button', { name: 'Upload your resume' })
    await userEvent.upload(screen.getByLabelText('Resume file'), pdf('Ada Lovelace CV.pdf'))

    expect(await screen.findByRole('link', { name: 'Ada Lovelace CV.pdf' })).toHaveAttribute('href', '/api/me/resume/file')
    expect(screen.getByText('178 KB · uploaded Dec 9, 2026', { exact: false })).toBeInTheDocument()
    const [pathname, , options] = uploadPresigned.mock.calls[0]!
    expect(pathname).toMatch(/^resumes\/7\/[0-9a-f-]{36}\.pdf$/)
    expect(options).toMatchObject({ access: 'private', handleUploadUrl: '/api/me/resume/upload-url', contentType: 'application/pdf' })
    expect(fetch).toHaveBeenLastCalledWith('/api/me/resume', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ pathname, fileName: 'Ada Lovelace CV.pdf' })
    }))
  })

  test('refuses another type or a file too large before uploading anything', async () => {
    stubFetch(json(status()))
    render(<ResumeUpload userId={1} onAddSkills={() => {}} />)
    const input = await screen.findByLabelText('Resume file')

    await userEvent.upload(input, new File(['hi'], 'notes.txt', { type: 'text/plain' }), { applyAccept: false })
    expect(screen.getByRole('alert')).toHaveTextContent('Pick a PDF or a Word (.docx) file')

    await userEvent.upload(input, pdf('big.pdf', 5 * 1024 * 1024 + 1))
    expect(screen.getByRole('alert')).toHaveTextContent('That file is larger than 5 MB')
    expect(uploadPresigned).not.toHaveBeenCalled()
  })

  test("shows the API's reason when it refuses the file", async () => {
    stubFetch(json(status()), json({ error: 'Upload a PDF or a Word (.docx) file' }, 400))
    uploadPresigned.mockResolvedValue({})
    render(<ResumeUpload userId={1} onAddSkills={() => {}} />)

    await userEvent.upload(await screen.findByLabelText('Resume file'), pdf())

    expect(await screen.findByRole('alert')).toHaveTextContent('Upload a PDF or a Word (.docx) file')
  })

  test('removes the file after a confirmation', async () => {
    const fetch = stubFetch(json(status({ file: FILE })), new Response(null, { status: 204 }))
    render(<ResumeUpload userId={1} onAddSkills={() => {}} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove file' }))

    expect(await screen.findByRole('button', { name: 'Upload your resume' })).toBeInTheDocument()
    expect(fetch).toHaveBeenLastCalledWith('/api/me/resume', expect.objectContaining({ method: 'DELETE' }))
  })

  test('offers the skills found in the resume', async () => {
    stubFetch(json(status({ file: FILE })))
    const onAddSkills = vi.fn()
    render(<ResumeUpload userId={1} onAddSkills={onAddSkills} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Add them to your skills' }))

    expect(onAddSkills).toHaveBeenCalledWith(['typescript', 'node'])
    expect(screen.getByRole('status')).toHaveTextContent('Save your profile to keep them')
  })

  describe("the resume's location (#358)", () => {
    const offered = { ...FILE, suggestedLocation: 'Austin, TX' }

    test('is offered to a profile without one, and added only when accepted', async () => {
      stubFetch(json(status({ file: offered })))
      const onAddLocation = vi.fn()
      render(<ResumeUpload userId={1} onAddSkills={() => {}} onAddLocation={onAddLocation} />)

      const use = await screen.findByRole('button', { name: 'Use it as your location' })
      expect(onAddLocation).not.toHaveBeenCalled()
      await userEvent.click(use)

      expect(onAddLocation).toHaveBeenCalledWith('Austin, TX')
      expect(screen.getByRole('status')).toHaveTextContent('Save your profile to keep it')
    })

    test('is not offered when the profile has one', async () => {
      stubFetch(json(status({ file: offered })))
      render(<ResumeUpload userId={1} onAddSkills={() => {}} hasLocation onAddLocation={() => {}} />)

      await screen.findByRole('link', { name: FILE.fileName })
      expect(screen.queryByRole('button', { name: 'Use it as your location' })).not.toBeInTheDocument()
    })
  })

  test('says when no text could be read from the file', async () => {
    stubFetch(json(status({ file: { ...FILE, hasText: false, suggestedSkills: [] } })))
    render(<ResumeUpload userId={1} onAddSkills={() => {}} />)

    expect(await screen.findByText(/No text could be read from this file/)).toBeInTheDocument()
  })

  test('links to the review of the resume\'s sections, saying when it was reviewed', async () => {
    stubFetch(json(status({ file: FILE })))
    const { unmount } = render(<ResumeUpload userId={1} onAddSkills={() => {}} />)

    expect(await screen.findByRole('link', { name: /Review how CodeHired reads it/ })).toHaveAttribute('href', '/profile/resume')
    unmount()

    stubFetch(json(status({ file: { ...FILE, reviewedAt: '2026-12-10T10:00:00Z' } })))
    render(<ResumeUpload userId={1} onAddSkills={() => {}} />)
    expect(await screen.findByRole('link', { name: "Edit your resume's sections" })).toBeInTheDocument()
    expect(screen.getByText(/Reviewed/)).toBeInTheDocument()
  })
})
