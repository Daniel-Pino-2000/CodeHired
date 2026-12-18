import { lazy, useEffect } from 'react'
import { Route, Routes } from 'react-router'
import { Layout } from './components/Layout.tsx'
import { AGENT_URL } from './config.ts'
import { ProtectedRoute } from './components/ProtectedRoute.tsx'
import { useScrollRestoration } from './hooks/useScrollRestoration.ts'
import { useApplicationsStore } from './store/applicationsStore.ts'
import { useAuthStore } from './store/authStore.ts'
import { useFavoritesStore } from './store/favoritesStore.ts'
import { useProfileStore } from './store/profileStore.ts'

// Each page is its own chunk, so a visit downloads only the pages it opens. Layout wraps them in
// Suspense while a chunk loads.
const HomePage = lazy(() => import('./pages/Home.tsx'))
const loadSearchPage = () => import('./pages/Search.tsx')
const loadJobDetailPage = () => import('./pages/JobDetail.tsx')
const SearchPage = lazy(loadSearchPage)
const JobDetailPage = lazy(loadJobDetailPage)
const CompanyPage = lazy(() => import('./pages/Company.tsx'))
const SourcesPage = lazy(() => import('./pages/Sources.tsx'))
const LoginPage = lazy(() => import('./pages/Login.tsx'))
const RegisterPage = lazy(() => import('./pages/Register.tsx'))
const UnsubscribePage = lazy(() => import('./pages/Unsubscribe.tsx'))
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmail.tsx'))
const PrivacyPage = lazy(() => import('./pages/Privacy.tsx'))
const AccountPage = lazy(() => import('./pages/Account.tsx'))
const SavedPage = lazy(() => import('./pages/Saved.tsx'))
const ApplicationsPage = lazy(() => import('./pages/Applications.tsx'))
const ProfilePage = lazy(() => import('./pages/Profile.tsx'))
const ResumeReviewPage = lazy(() => import('./pages/ResumeReview.tsx'))
const StrengthenResumePage = lazy(() => import('./pages/StrengthenResume.tsx'))
const RecommendationsPage = lazy(() => import('./pages/Recommendations.tsx'))
const TodayPage = lazy(() => import('./pages/Today.tsx'))
const AssistantPage = lazy(() => import('./pages/Assistant.tsx'))
const SampleDemoPage = lazy(() => import('./pages/SampleDemo.tsx'))
const AdminAiPage = lazy(() => import('./pages/AdminAi.tsx'))
const NotFoundPage = lazy(() => import('./pages/NotFound.tsx'))

export default function App () {
  const fetchMe = useAuthStore((state) => state.fetchMe)
  const recheck = useAuthStore((state) => state.recheck)
  const userId = useAuthStore((state) => state.user?.id)
  const loadFavorites = useFavoritesStore((state) => state.load)
  const resetFavorites = useFavoritesStore((state) => state.reset)
  const loadApplications = useApplicationsStore((state) => state.load)
  const resetApplications = useApplicationsStore((state) => state.reset)
  const loadProfile = useProfileStore((state) => state.load)
  const resetProfile = useProfileStore((state) => state.reset)

  // Back and Forward return to where you were on the page; a new page starts at the top
  useScrollRestoration()

  // Search and Job detail are the main flow: fetch their chunks once the browser is idle, so the first
  // click on a search or a job doesn't wait for code. Safari has no requestIdleCallback.
  useEffect(() => {
    const preload = () => {
      loadSearchPage()
      loadJobDetailPage()
    }
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(preload, { timeout: 3000 })
      return () => window.cancelIdleCallback(id)
    }
    const timer = setTimeout(preload, 1000)
    return () => clearTimeout(timer)
  }, [])

  // Restores the session on page load: the cookie survives a refresh, the store doesn't
  useEffect(() => {
    fetchMe()
  }, [fetchMe])

  // A tab left open (overnight, or across a deploy) checks the session again when it comes back,
  // at most once a minute, so a session that ended shows as signed out before the next click (#158)
  useEffect(() => {
    let last = Date.now()
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 60_000) return
      last = Date.now()
      recheck()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [recheck])

  // Saved jobs, applications and the profile belong to whoever is signed in: load them on sign-in, forget
  // them on sign-out
  useEffect(() => {
    if (userId) {
      loadFavorites()
      loadApplications()
      loadProfile()
    } else {
      resetFavorites()
      resetApplications()
      resetProfile()
    }
  }, [userId, loadFavorites, resetFavorites, loadApplications, resetApplications, loadProfile, resetProfile])

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path='search' element={<SearchPage />} />
        <Route path='jobs/:id' element={<JobDetailPage />} />
        <Route path='companies/:slug' element={<CompanyPage />} />
        <Route path='sources' element={<SourcesPage />} />
        <Route path='login' element={<LoginPage />} />
        <Route path='register' element={<RegisterPage />} />
        <Route path='unsubscribe' element={<UnsubscribePage />} />
        <Route path='verify-email' element={<VerifyEmailPage />} />
        <Route path='privacy' element={<PrivacyPage />} />
        {/* The sample demo (#230): saved results, no agent call, so it works anywhere */}
        <Route path='demo' element={<SampleDemoPage />} />
        {/* Only where the agent service runs: in development and on Vercel (#127). Public: signed out it
            shows a preview (#184) */}
        {AGENT_URL !== null && <Route path='assistant' element={<AssistantPage />} />}

        {/* Pages that need an account */}
        <Route element={<ProtectedRoute />}>
          <Route path='account' element={<AccountPage />} />
          <Route path='saved' element={<SavedPage />} />
          <Route path='applications' element={<ApplicationsPage />} />
          <Route path='profile' element={<ProfilePage />} />
          <Route path='profile/resume' element={<ResumeReviewPage />} />
          {AGENT_URL !== null && <Route path='profile/strengthen' element={<StrengthenResumePage />} />}
          <Route path='recommendations' element={<RecommendationsPage />} />
          <Route path='today' element={<TodayPage />} />
        </Route>

        {/* Admins only (#232): the API answers 404 to anyone else, and the page shows Not found */}
        <Route path='admin/ai' element={<AdminAiPage />} />
        <Route path='*' element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
