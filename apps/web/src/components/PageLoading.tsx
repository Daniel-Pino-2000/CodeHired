import { useEffect, useState } from 'react'
import styles from './PageLoading.module.css'

// Loads quicker than this show nothing, so a cached chunk doesn't flash a skeleton
export const PAGE_LOADING_DELAY_MS = 200

// The Suspense fallback while a page's code loads. Screen readers hear "Loading page…" at once; the
// skeleton appears only after a short delay.
export function PageLoading () {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), PAGE_LOADING_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  return (
    <div className={`container ${styles.page}`} role='status' aria-busy='true'>
      <span className='visually-hidden'>Loading page…</span>
      {visible && (
        <div className={styles.skeleton} aria-hidden='true' data-testid='page-skeleton'>
          <div className={styles.title} />
          <div className={styles.line} />
          <div className={styles.block} />
          <div className={styles.block} />
        </div>
      )}
    </div>
  )
}
