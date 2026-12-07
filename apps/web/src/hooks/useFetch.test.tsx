import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { clearFetchCache, useFetch } from './useFetch.ts'

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('useFetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    clearFetchCache()
  })

  test('loads, then gives the data', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({ n: 1 })))
    const { result } = renderHook(() => useFetch<{ n: number }>('/a'))

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.data).toEqual({ n: 1 })
    expect(result.current.error).toBeNull()
  })

  test('keeps the previous data while the next path loads', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => respond({ url })))
    const { result, rerender } = renderHook(({ path }) => useFetch<{ url: string }>(path), { initialProps: { path: '/a' } })
    await waitFor(() => expect(result.current.loading).toBe(false))

    rerender({ path: '/b' })
    expect(result.current.loading).toBe(true)
    expect(result.current.data?.url).toContain('/a')
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.data?.url).toContain('/b')
  })

  test('shows a cached answer at once when going back to a path, and fetches it again', async () => {
    const fetchMock = vi.fn(async (url: string) => respond({ url }))
    vi.stubGlobal('fetch', fetchMock)
    const { result, rerender } = renderHook(({ path }) => useFetch<{ url: string }>(path), { initialProps: { path: '/a' } })
    await waitFor(() => expect(result.current.loading).toBe(false))
    rerender({ path: '/b' })
    await waitFor(() => expect(result.current.data?.url).toContain('/b'))

    rerender({ path: '/a' })
    expect(result.current.loading).toBe(false)
    expect(result.current.data?.url).toContain('/a')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  })

  test('reports an API error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond({ error: 'Nope' }, 404)))
    const { result } = renderHook(() => useFetch('/missing'))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error?.message).toBe('Nope')
    expect(result.current.data).toBeNull()
  })
})
