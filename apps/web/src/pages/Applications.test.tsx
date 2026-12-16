import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, test } from 'vitest'
import type { Application } from '@codehired/shared/api'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import { applicationsByJob } from '../utils/applications.ts'
import ApplicationsPage from './Applications.tsx'

const application = (id: number, fields: Partial<Application> = {}): Application => ({
  id, jobId: null, company: 'Acme', title: `Job ${id}`, url: null, source: null,
  status: 'saved', notes: '', appliedAt: null, followUpAt: null, open: null,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', ...fields
})

const TRACKED = application(1, { jobId: 'job-1', title: 'Backend Engineer', source: 'Remotive', open: true })
const MANUAL = application(2, { title: 'Platform Engineer' })

// The job page, standing in: what the link opened it with
function JobPage () {
  const { pathname, state } = useLocation()
  return <p>Job page {pathname} {JSON.stringify(state)}</p>
}

describe('ApplicationsPage', () => {
  beforeEach(() => {
    const applications = [TRACKED, MANUAL]
    useApplicationsStore.setState({ applications, byJob: applicationsByJob(applications), status: 'ready', error: null })
  })

  test("tailors a CodeHired job's application on its page, with the job chosen (#135)", async () => {
    render(
      <MemoryRouter initialEntries={['/applications']}>
        <Routes>
          <Route path='/applications' element={<ApplicationsPage />} />
          <Route path='/jobs/:id' element={<JobPage />} />
        </Routes>
      </MemoryRouter>
    )

    // Only one: a manual entry has no posting to tailor from
    const link = screen.getByRole('link', { name: /^Tailor my application/ })
    // jsdom drops the space at the start of the hidden span; browsers keep it
    expect(link).toHaveAccessibleName(/^Tailor my application ?for Backend Engineer$/)

    await userEvent.click(link)
    expect(screen.getByText('Job page /jobs/job-1 {"from":"/applications","tailor":true}')).toBeInTheDocument()
  })
})
