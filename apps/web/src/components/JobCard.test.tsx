import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import type { Application, Job, RecommendedJob } from '@codehired/shared/api'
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

describe('JobCard fit score', () => {
  const recommended = {
    ...job,
    technologies: ['node', 'go'],
    fit: {
      score: 62,
      matchedSkills: ['node'],
      missingSkills: ['go'],
      levelMatch: 'close',
      workplaceMatch: 'match',
      reason: '62/100: 1 of 2 technologies match; the job is senior, they want mid.'
    }
  } as unknown as RecommendedJob

  test('a recommended job shows its score, why, and the missing skills', () => {
    render(<MemoryRouter><JobCard job={recommended} /></MemoryRouter>)
    expect(screen.getByText('62').textContent).toBe('62/100 fit')
    expect(screen.getByText('Why this score:').parentElement?.textContent).toBe('Why this score: Uses Node.js · one level off · your workplace')
    expect(screen.getByText('Missing:').parentElement?.textContent).toBe('Missing: Go')
  })

  test('a plain job shows no score', () => {
    renderCard()
    expect(screen.queryByText(/Why this score/)).toBeNull()
  })
})
