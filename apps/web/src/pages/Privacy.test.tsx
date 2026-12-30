import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, test } from 'vitest'
import PrivacyPage from './Privacy.tsx'

describe('PrivacyPage', () => {
  test('shows the date, the contact address and where to delete the account', () => {
    render(<MemoryRouter><PrivacyPage /></MemoryRouter>)

    expect(screen.getByRole('heading', { level: 1, name: 'Privacy' })).toBeInTheDocument()
    expect(screen.getByText('December 29, 2026')).toHaveAttribute('datetime', '2026-12-29')
    expect(screen.getByRole('link', { name: 'codehired.alerts@gmail.com' })).toHaveAttribute('href', 'mailto:codehired.alerts@gmail.com')
    expect(screen.getAllByRole('link', { name: 'Account' })[0]).toHaveAttribute('href', '/account')
    expect(screen.getByRole('link', { name: 'Data sources' })).toHaveAttribute('href', '/sources')
  })

  test('says what work authorization is used for, and that it is optional (#358)', () => {
    render(<MemoryRouter><PrivacyPage /></MemoryRouter>)

    const item = screen.getByText('Your work authorization').closest('li')!
    expect(item).toHaveTextContent('only if you choose to say it')
    expect(item).toHaveTextContent('never sent to an AI model')
    expect(item).toHaveTextContent('deleted with your account')
  })

  test('says who sees a pasted posting and how to remove it (#359)', () => {
    render(<MemoryRouter><PrivacyPage /></MemoryRouter>)

    const item = screen.getByText('Job postings you paste:').closest('li')!
    expect(item).toHaveTextContent('stored for you alone')
    expect(item).toHaveTextContent('never added to the job, shown to anyone else')
    expect(item).toHaveTextContent('remove it on the job')
    expect(item).toHaveTextContent('deleted with your account')
  })

  test('says what the resume vector is, where it is made and when it is deleted (#267)', () => {
    render(<MemoryRouter><PrivacyPage /></MemoryRouter>)

    const resumeNumbers = screen.getByText("Your resume's numbers:").closest('li')!
    expect(resumeNumbers).toHaveTextContent('all-MiniLM-L6-v2')
    expect(resumeNumbers).toHaveTextContent("isn't sent to any outside service")
    expect(resumeNumbers).toHaveTextContent('deleted when you remove your resume or delete your account')
    expect(screen.getByRole('link', { name: 'Recommendations' })).toHaveAttribute('href', '/recommendations')
    expect(screen.getByText(/profile, resume text and its numbers, answers/)).toBeInTheDocument()
  })
})
