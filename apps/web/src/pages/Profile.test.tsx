import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Profile, User } from '@codehired/shared/api'
import { useAuthStore } from '../store/authStore.ts'
import { useProfileStore } from '../store/profileStore.ts'
import ProfilePage from './Profile.tsx'

const USER: User = { id: 1, name: 'Ada', email: 'ada@example.com', role: 'candidate', createdAt: '2026-12-01T00:00:00.000Z', emailVerified: true, verifyBy: null, verificationRequired: false }

const PROFILE: Profile = {
  headline: null,
  location: null,
  bio: '',
  skills: [],
  otherSkills: [],
  yearsOfExperience: null,
  workAuthorization: null,
  desiredLevels: [],
  desiredWorkplaces: [],
  links: { github: null, linkedin: null, portfolio: null },
  resumeUrl: null,
  updatedAt: null
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

// The bodies PUT /me/profile got; it answers with what was saved
const saved: Partial<Profile>[] = []

function renderPage (profile: Partial<Profile> = {}, path = '/profile') {
  useProfileStore.setState({ profile: { ...PROFILE, ...profile }, status: 'ready' })
  return render(<MemoryRouter initialEntries={[path]}><ProfilePage /></MemoryRouter>)
}

const group = () => screen.getByRole('group', { name: 'Work authorization in the US (optional)' })
const choice = (name: string) => within(group()).getByRole('radio', { name })
const save = async () => {
  await userEvent.click(screen.getByRole('button', { name: /^Save/ }))
  await screen.findByText(/Profile saved/)
}

describe('work authorization on the profile (#358)', () => {
  beforeEach(() => {
    saved.length = 0
    // jsdom has no layout to scroll
    Element.prototype.scrollIntoView = vi.fn()
    useAuthStore.setState({ user: USER, status: 'ready' })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return json({ uploadsEnabled: false, maxSizeBytes: 1, file: null })
      const body = JSON.parse(String(init.body)) as Partial<Profile>
      saved.push(body)
      return json({ ...PROFILE, ...body })
    }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  test('starts as "Prefer not to say", and says why it asks and who sees it', async () => {
    renderPage()

    expect(choice('Prefer not to say')).toBeChecked()
    expect(group()).toHaveAccessibleDescription(/fit checks and daily jobs compare.*Employers don't see it.*never sent to the AI/)
    await save()
    expect(saved[0]).toHaveProperty('workAuthorization', null)
  })

  test('saves an answer, which the preview leaves out, and clears it again', async () => {
    renderPage()

    await userEvent.click(choice('US citizen'))
    expect(screen.getByRole('article', { name: 'Preview' })).not.toHaveTextContent('citizen')
    await save()
    expect(saved[0]).toHaveProperty('workAuthorization', 'us_citizen')

    await userEvent.click(choice('Prefer not to say'))
    await save()
    expect(saved[1]).toHaveProperty('workAuthorization', null)
  })

  test('a link from a fit check puts the focus on the field it needs', () => {
    const { unmount } = renderPage({ workAuthorization: 'needs_sponsorship' }, '/profile#work-authorization')
    expect(within(group()).getAllByRole('radio').find((radio) => (radio as HTMLInputElement).checked)).toHaveFocus()
    unmount()

    renderPage({}, '/profile#location')
    expect(screen.getByLabelText('Location')).toHaveFocus()
  })
})
