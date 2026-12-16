import { useEffect } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ActiveFilters } from '../components/ActiveFilters.tsx'
import { AiPausedNotice } from '../components/AiPausedNotice.tsx'
import { JobList } from '../components/JobList.tsx'
import { Pagination } from '../components/Pagination.tsx'
import { SearchFilters } from '../components/SearchFilters.tsx'
import { AGENT_URL, MAIN_FILTER_KEYS, MORE_FILTER_KEYS, PAGE_SIZE } from '../config.ts'
import type { FilterKey, SearchFilterValues } from '../config.ts'
import { useRecommendations, useSources } from '../hooks/useJobs.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { withoutValue } from '../utils/filterList.ts'
import { scrollToTop } from '../utils/scroll.ts'
import styles from './Recommendations.module.css'

const FILTER_KEYS = [...MAIN_FILTER_KEYS, ...MORE_FILTER_KEYS]

// "Recommended for you" (#133): every listed job that uses one of the profile's skills, ranked by
// the fit score, best first. The search filters narrow the list; the order is always by fit.
// Behind ProtectedRoute. Filters and page live in the URL, like the search page.
export default function RecommendationsPage () {
  const [searchParams, setSearchParams] = useSearchParams()

  const filters = Object.fromEntries(FILTER_KEYS.map((key) => [key, searchParams.get(key) ?? ''])) as SearchFilterValues
  const currentPage = Math.max(1, Number(searchParams.get('page')) || 1)

  const { jobs, total, needsSkills, loading, error } = useRecommendations({
    ...filters,
    limit: PAGE_SIZE,
    offset: (currentPage - 1) * PAGE_SIZE
  })
  const { sources } = useSources()
  const aiPaused = useAiPaused()

  const totalPages = Math.ceil(total / PAGE_SIZE)

  // An empty value (or null) removes the parameter
  const updateParams = (changes: Record<string, string | number | null | undefined>) => {
    setSearchParams((params) => {
      for (const [key, value] of Object.entries(changes)) {
        if (value) params.set(key, String(value))
        else params.delete(key)
      }
      return params
    }, { replace: true })
  }

  // A page past the end (an old link, or fewer jobs since) shows the last page instead
  const pastLastPage = !loading && !error && currentPage > Math.max(totalPages, 1)
  useEffect(() => {
    if (!pastLastPage) return
    setSearchParams((params) => {
      if (totalPages > 1) params.set('page', String(totalPages))
      else params.delete('page')
      return params
    }, { replace: true })
  }, [pastLastPage, totalPages, setSearchParams])

  const handleFiltersChange = (changes: Partial<Record<FilterKey, string | null>>) => updateParams({ ...changes, page: null })
  const handleRemove = (key: FilterKey, value?: string) =>
    handleFiltersChange({ [key]: value === undefined ? null : withoutValue(filters[key], value) })
  const handleClear = () => setSearchParams({}, { replace: true })

  const handlePageChange = (page: number) => {
    updateParams({ page: page === 1 ? null : page })
    scrollToTop()
  }

  return (
    <section className={`container ${styles.page}`}>
      <title>Recommended for you · CodeHired</title>

      <header className={styles.header}>
        <h1>Recommended for you</h1>
        <p className={styles.subtitle}>
          Every open job that uses one of your skills, ranked by how well it fits your profile: skills first,
          then level and workplace. <Link to='/profile'>Edit profile</Link>
        </p>
        {/* While the AI features are paused, why the link is gone (#220) */}
        {AGENT_URL !== null && !needsSkills && aiPaused && <AiPausedNotice compact />}
        {AGENT_URL !== null && !needsSkills && !aiPaused && (
          <p className={styles.subtitle}>
            <Link to='/profile/strengthen'>Strengthen my resume for these jobs</Link>: what the top ten ask for, and
            changes to your resume that bring it out, from what your resume already says.
          </p>
        )}
      </header>

      {needsSkills
        ? (
          <div className={styles.empty}>
            <h2>Add your skills to get recommendations</h2>
            <p>We rank jobs by the technologies you work with, so your profile needs at least one skill.</p>
            <Link to='/profile' className='button button-primary'>Add skills</Link>
          </div>
          )
        : (
          <>
            <SearchFilters filters={filters} sources={sources} onChange={handleFiltersChange} />
            <ActiveFilters filters={filters} sources={sources} onRemove={handleRemove} onClear={handleClear} />

            <p className={styles.count} aria-live='polite'>
              {!error && !loading && `${total} ${total === 1 ? 'job' : 'jobs'} use your skills, best fit first`}
            </p>

            <JobList
              jobs={jobs}
              loading={loading}
              error={error}
              headingLevel={2}
              emptyMessage='No open job uses your skills with these filters. Try fewer filters, or add more skills to your profile.'
            />

            <Pagination currentPage={currentPage} totalPages={totalPages} onPageChange={handlePageChange} />
          </>
          )}
    </section>
  )
}
