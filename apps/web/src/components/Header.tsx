import { useEffect, useRef, useState } from 'react'
import { Link, NavLink, useLocation } from 'react-router'
import { AGENT_URL } from '../config.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import { lastSearchPath } from '../utils/lastSearch.ts'
import { LogoMark } from './LogoMark.tsx'
import { UserMenu } from './UserMenu.tsx'
import styles from './Header.module.css'

export function Header () {
  const user = useAuthStore((state) => state.user)
  const status = useAuthStore((state) => state.status)
  const location = useLocation()
  const navClass = ({ isActive }: { isActive: boolean }) => `${styles.navLink} ${isActive ? styles.active : ''}`

  // On narrow screens the main links fold behind a "Menu" button. The menu remembers the page it
  // was opened on, so it closes by itself when you go to another one.
  const [openOn, setOpenOn] = useState<string | null>(null)
  const menuOpen = openOn === location.pathname
  const navRef = useRef<HTMLElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!menuOpen) return

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (navRef.current?.contains(target) || toggleRef.current?.contains(target)) return
      setOpenOn(null)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpenOn(null)
      toggleRef.current?.focus()
    }

    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuOpen])

  // "Sign in" brings you back to this page. From the login and register pages it keeps the
  // page you were heading to (`?next=`) instead.
  const onAuthPage = ['/login', '/register'].includes(location.pathname)
  const signInPath = onAuthPage ? `/login${location.search}` : loginPath(location)

  return (
    <header className={styles.header}>
      <div className={`container ${styles.inner}`}>
        <Link to='/' className={styles.logo} aria-label='CodeHired home'>
          <LogoMark className={styles.logoMark} />
          <span className={styles.wordmark}>codehired<span className={styles.dot}>.</span></span>
        </Link>

        <div className={styles.end}>
          <button
            ref={toggleRef}
            type='button'
            className={styles.menuToggle}
            aria-expanded={menuOpen}
            aria-controls='main-nav'
            onClick={() => setOpenOn(menuOpen ? null : location.pathname)}
          >
            <svg className={styles.menuIcon} viewBox='0 0 24 24' aria-hidden='true'>
              {menuOpen
                ? <path d='M6 6l12 12M18 6L6 18' />
                : <path d='M4 7h16M4 12h16M4 17h16' />}
            </svg>
            Menu
          </button>

          <nav
            ref={navRef}
            id='main-nav'
            className={`${styles.nav} ${menuOpen ? styles.navOpen : ''}`}
            aria-label='Main'
          >
            <NavLink to='/' end className={navClass} onClick={() => setOpenOn(null)}>Home</NavLink>
            {/* Brings back the last search of this tab, read on each render (the header re-renders on every navigation) */}
            <NavLink to={lastSearchPath()} className={navClass} onClick={() => setOpenOn(null)}>Jobs</NavLink>
            {/* For everyone: signed out it shows a preview (#184). Only where the agent service runs (#127) */}
            {AGENT_URL !== null && (
              <NavLink to='/assistant' className={navClass} onClick={() => setOpenOn(null)}>
                Assistant<span className={styles.badge} aria-hidden='true'>AI</span>
              </NavLink>
            )}
          </nav>

          {/* Nothing until GET /auth/me answers, so a signed-in user never sees "Sign in" flash */}
          {status === 'ready' && (user
            ? <UserMenu user={user} />
            : <Link to={signInPath} className={`button button-secondary ${styles.signIn}`}>Sign in</Link>)}
        </div>
      </div>
    </header>
  )
}
