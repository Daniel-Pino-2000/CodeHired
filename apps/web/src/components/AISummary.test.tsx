import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { AISummary } from './AISummary.tsx'

const SUMMARY = [
  'Role: Senior backend engineer, remote.',
  'Stack: Node.js, PostgreSQL',
  'Requirements: 5 years of Node.js; SQL',
  'Salary: Not stated',
  'Red flags: Asks for a fee to apply'
].join('\n')

// A text response that arrives in pieces; `hold` keeps the stream open after them, `cut` fails it
// once they are read
function streamed (pieces: string[], { hold = false, cut = false } = {}) {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start (controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece))
      if (!hold && !cut) controller.close()
    },
    pull (controller) {
      if (cut) controller.error(new TypeError('network error'))
    }
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

const jsonError = (error: string, status: number) => new Response(JSON.stringify({ error }), { status })

async function clickSummarize () {
  await userEvent.click(screen.getByRole('button', { name: 'Summarize with AI' }))
}

describe('AISummary', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  test('streams the summary in, line by line', async () => {
    const fetch = vi.fn(async () => streamed([SUMMARY.slice(0, 30), SUMMARY.slice(30)]))
    vi.stubGlobal('fetch', fetch)
    render(<AISummary jobId='job 1' />)

    await clickSummarize()

    expect(await screen.findByText('Asks for a fee to apply', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Senior backend engineer, remote.', { exact: false })).toBeInTheDocument()
    expect(screen.getByText(/Written by AI/)).toBeInTheDocument()
    // Done: no button to ask again
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith('/api/ai/summary/job%201', expect.objectContaining({ credentials: 'include' }))
  })

  test('shows the first words while the rest is on its way', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamed(['Role: Backend engineer'], { hold: true })))
    render(<AISummary jobId='1' />)

    await clickSummarize()

    expect(await screen.findByText('Backend engineer', { exact: false })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Summarizing…' })).toBeDisabled()
  })

  test("shows the API's message for a rate limit or quota, and lets you try again", async () => {
    const message = "Today's free AI quota is used up. Try again tomorrow."
    vi.stubGlobal('fetch', vi.fn(async () => jsonError(message, 429)))
    render(<AISummary jobId='1' />)

    await clickSummarize()

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  test('drops a summary that was cut off', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamed(['Role: Backend'], { cut: true })))
    render(<AISummary jobId='1' />)

    await clickSummarize()

    expect(await screen.findByRole('alert')).toHaveTextContent('The summary was cut off')
    await waitFor(() => expect(screen.queryByText('Backend', { exact: false })).not.toBeInTheDocument())
  })
})
