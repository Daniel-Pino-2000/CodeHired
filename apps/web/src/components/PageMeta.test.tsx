import { render } from '@testing-library/react'
import { beforeEach, describe, expect, test } from 'vitest'
import { PageMeta } from './PageMeta.tsx'

const content = (selector: string) => document.head.querySelector<HTMLMetaElement>(selector)?.content

describe('PageMeta', () => {
  beforeEach(() => {
    // The tags index.html starts with
    document.head.innerHTML = `
      <meta name="description" content="Default description">
      <meta property="og:title" content="CodeHired">
      <meta property="og:description" content="Default description">
      <meta property="og:url" content="https://codehired.vercel.app/">
      <meta name="twitter:title" content="CodeHired">
      <meta name="twitter:description" content="Default description">
    `
  })

  test("updates index.html's tags in place and puts them back on unmount", () => {
    const { unmount } = render(<PageMeta title='Search jobs · CodeHired' description='Find a job' />)

    expect(document.title).toBe('Search jobs · CodeHired')
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(content('meta[name="description"]')).toBe('Find a job')
    expect(content('meta[property="og:title"]')).toBe('Search jobs · CodeHired')
    expect(content('meta[property="og:description"]')).toBe('Find a job')
    expect(content('meta[property="og:url"]')).toBe(`${window.location.origin}${window.location.pathname}`)
    expect(content('meta[name="twitter:description"]')).toBe('Find a job')

    unmount()
    expect(content('meta[name="description"]')).toBe('Default description')
    expect(content('meta[property="og:url"]')).toBe('https://codehired.vercel.app/')
  })
})
