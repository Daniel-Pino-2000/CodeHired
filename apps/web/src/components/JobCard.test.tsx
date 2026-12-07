import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import type { Application, Job } from '@codehired/shared/api'
import { afterEach, describe, expect, test } from 'vitest'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import { applicationsByJob } from '../utils/applications.ts'
import { JobCard } from './JobCard.tsx'

const job = {
  id: 'job-1',
  title: 'Backend engineer',
  company: 'Acme',
  location: 'Remote',
  workplace: 'remote',
  level: 'senior',
  technologies: ['node'],
  createdAt: '2026-12-01T00:00:00.000Z'
} as unknown as Job

function track (status: Application['status']) {
  const application = { id: 1, jobId: job.id, status, appliedAt: '2026-12-03' } as unknown as Application
  useApplicationsStore.setState({ applications: [application], byJob: applicationsByJob([application]) })
}

const renderCard = () => render(<MemoryRouter><JobCard job={job} /></MemoryRouter>)

describe('JobCard application tag', () => {
  afterEach(() => { useApplicationsStore.setState({ applications: [], byJob: new Map() }) })

  test('no application, no tag', () => {
    renderCard()
    expect(screen.queryByText(/Applied|Interviewing/)).toBeNull()
  })

  test('applied shows Applied with the date', () => {
    track('applied')
    renderCard()
    expect(screen.getByText(/Applied/).closest('li')?.textContent).toMatch(/✓ Applied on/)
  })

  test('interviewing shows its label', () => {
    track('interviewing')
    renderCard()
    expect(screen.getByText('Interviewing')).toBeTruthy()
  })

  test('saved shows no tag', () => {
    track('saved')
    renderCard()
    expect(screen.queryByText('Saved')).toBeNull()
  })
})
