import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, test } from 'vitest'
import Markdown from './Markdown.tsx'

const renderText = (text: string) => render(<MemoryRouter><Markdown text={text} /></MemoryRouter>)

describe('Markdown', () => {
  test('shows bold labels and real bullets, with no asterisks', () => {
    const { container } = renderText('**Fit:** 0 / 100 – not a good match.\n\n**Why:**\n- **Level mismatch:** senior role.\n- **Technologies:** Go.')

    expect(screen.getByText('Fit:').tagName).toBe('STRONG')
    expect(screen.getByText('Level mismatch:').closest('li')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(container.textContent).not.toContain('*')
  })

  test('shows HTML in the text as text', () => {
    const { container } = renderText('Look <img src=x onerror=alert(1)> and <script>alert(1)</script>')

    expect(container.querySelector('img, script')).toBeNull()
    expect(container.textContent).toBe('Look <img src=x onerror=alert(1)> and <script>alert(1)</script>')
  })

  test('a javascript: or data: link keeps only its words', () => {
    const { container } = renderText('[x](javascript:alert(1)) and [y](data:text/html,hi)')

    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toBe('x and y')
  })

  test('a job opens in the same tab, another site in a new one', () => {
    renderText('[Backend Engineer](/jobs/42) at [Acme](https://acme.example)')

    const job = screen.getByRole('link', { name: 'Backend Engineer' })
    expect(job).toHaveAttribute('href', '/jobs/42')
    expect(job).not.toHaveAttribute('target')
    const site = screen.getByRole('link', { name: /^Acme ?\(opens in a new tab\)$/ })
    expect(site).toHaveAttribute('href', 'https://acme.example/')
    expect(site).toHaveAttribute('target', '_blank')
    expect(site).toHaveAttribute('rel', 'noopener noreferrer')
  })
})
