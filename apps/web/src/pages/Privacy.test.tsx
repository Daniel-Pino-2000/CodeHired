import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, test } from 'vitest'
import PrivacyPage from './Privacy.tsx'

describe('PrivacyPage', () => {
  test('shows the date, the contact address and where to delete the account', () => {
    render(<MemoryRouter><PrivacyPage /></MemoryRouter>)

    expect(screen.getByRole('heading', { level: 1, name: 'Privacy' })).toBeInTheDocument()
    expect(screen.getByText('December 11, 2026')).toHaveAttribute('datetime', '2026-12-11')
    expect(screen.getByRole('link', { name: 'codehired.alerts@gmail.com' })).toHaveAttribute('href', 'mailto:codehired.alerts@gmail.com')
    expect(screen.getAllByRole('link', { name: 'Account' })[0]).toHaveAttribute('href', '/account')
    expect(screen.getByRole('link', { name: 'Data sources' })).toHaveAttribute('href', '/sources')
  })
})
