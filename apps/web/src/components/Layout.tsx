import { Suspense, useEffect, useState } from 'react'
import type { MouseEvent } from 'react'
import { Outlet } from 'react-router'
import { Header } from './Header.tsx'
import { Footer } from './Footer.tsx'

// Focuses <main> without touching the URL: a #main hash would stay in the address bar and in history
function skipToContent (event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault()
  document.getElementById('main')?.focus()
}

function PageLoading () {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const timeout = window.setTimeout(() => setVisible(true), 200)
    return () => window.clearTimeout(timeout)
  }, [])

  return (
    <p className={visible ? undefined : 'visually-hidden'} role='status'>
      Loading page…
    </p>
  )
}

export function Layout () {
  return (
    <>
      {/* The first Tab stop: jumps over the header to the page itself */}
      <a href='#main' className='skip-link' onClick={skipToContent}>Skip to content</a>
      <Header />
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
