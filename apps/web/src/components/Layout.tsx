import { Suspense, useEffect } from 'react'
import type { MouseEvent } from 'react'
import { Outlet } from 'react-router'
import { Header } from './Header.tsx'
import { Footer } from './Footer.tsx'
import { PageLoading } from './PageLoading.tsx'
import { VerifyEmailBanner } from './VerifyEmailBanner.tsx'
import { useAiStatusStore } from '../store/aiStatusStore.ts'
import { useAuthStore } from '../store/authStore.ts'

// Focuses <main> without touching the URL: a #main hash would stay in the address bar and in history
function skipToContent (event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault()
  document.getElementById('main')?.focus()
}

// Asks the agent whether the AI features are paused for this user (#220), once GET /auth/me has
// answered and again after each sign-in or sign-out: the allowlist goes by user id
function useAiStatus () {
  const ready = useAuthStore((state) => state.status === 'ready')
  const userId = useAuthStore((state) => state.user?.id ?? null)
  const load = useAiStatusStore((state) => state.load)
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    void load(userId, controller.signal)
    return () => controller.abort()
  }, [ready, userId, load])
}

export function Layout () {
  useAiStatus()
  return (
    <>
      {/* The first Tab stop: jumps over the header to the page itself */}
      <a href='#main' className='skip-link' onClick={skipToContent}>Skip to content</a>
      <Header />
      <VerifyEmailBanner />
      {/* tabIndex -1 lets the skip link move focus here, so the next Tab starts inside the page */}
      <main id='main' tabIndex={-1} style={{ flex: 1 }}>
        <Suspense fallback={<PageLoading />}>
          <Outlet />
        </Suspense>
      </main>
      <Footer />
    </>
  )
}
