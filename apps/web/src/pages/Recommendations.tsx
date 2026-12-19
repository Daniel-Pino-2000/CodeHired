import { useEffect, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { Job } from '@codehired/shared/api'
import { ActiveFilters } from '../components/ActiveFilters.tsx'
import { AiPausedNotice } from '../components/AiPausedNotice.tsx'
import { JobList } from '../components/JobList.tsx'
import { Pagination } from '../components/Pagination.tsx'
import { SearchFilters } from '../components/SearchFilters.tsx'
import { AGENT_URL, MAIN_FILTER_KEYS, MORE_FILTER_KEYS, PAGE_SIZE } from '../config.ts'
import type { FilterKey, SearchFilterValues } from '../config.ts'
import { useMatches, useRecommendations, useSources } from '../hooks/useJobs.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { withoutValue } from '../utils/filterList.ts'
import { scrollToTop } from '../utils/scroll.ts'
import styles from './Recommendations.module.css'

const FILTER_KEYS = [...MAIN_FILTER_KEYS, ...MORE_FILTER_KEYS]

// How the list is ranked: by the uploaded resume (#233: how close each posting is to the resume,
// by sentence embeddings; see the matching eval in docs/agent_eval.md), or by the fit score (#133).
// `rank` in the URL; by the resume unless asked, and by fit when there is no resume.
type Rank = 'resume' | 'fit'

interface ListProps {
  filters: SearchFilterValues
  currentPage: number
  onPastLastPage: (totalPages: number) => void
  onPageChange: (page: number) => void
}

// The count, the list and the pages, the same for both rankings
function Results ({ jobs, total, loading, error, count, emptyMessage, currentPage, onPastLastPage, onPageChange }: {
  jobs: Job[]
  total: number
  loading: boolean
  error: Error | null
  count: string
  emptyMessage: string
} & Omit<ListProps, 'filters'>) {
  const totalPages = Math.ceil(total / PAGE_SIZE)

  // A page past the end (an old link, or fewer jobs since) shows the last page instead
  const pastLastPage = !loading && !error && currentPage > Math.max(totalPages, 1)
  useEffect(() => {
    if (pastLastPage) onPastLastPage(totalPages)
  }, [pastLastPage, totalPages, onPastLastPage])

  return (
    <>
      <p className={styles.count} aria-live='polite'>{!error && !loading && count}</p>
      <JobList jobs={jobs} loading={loading} error={error} headingLevel={2} emptyMessage={emptyMessage} />
      <Pagination currentPage={currentPage} totalPages={totalPages} onPageChange={onPageChange} />
    </>
  )
}

// Strengthen works from the ten best by fit score (#135), whichever ranking is on screen
function StrengthenLink ({ shown }: { shown: Rank }) {
  const aiPaused = useAiPaused()
  if (AGENT_URL === null) return null
  // While the AI features are paused, why the link is gone (#220)
  if (aiPaused) return <AiPausedNotice compact />
  return (
    <p className={styles.subtitle}>
      <Link to='/profile/strengthen'>Strengthen my resume for {shown === 'fit' ? 'these jobs' : 'my best-fit jobs'}</Link>:
      what the top ten by fit score ask for, and changes to your resume that bring it out, from what your resume
      already says.
    </p>
  )
}

function FitRanking ({ note, ...props }: ListProps & { note?: ReactNode }) {
  const { jobs, total, needsSkills, loading, error } = useRecommendations({
    ...props.filters,
    limit: PAGE_SIZE,
    offset: (props.currentPage - 1) * PAGE_SIZE
  })

  if (needsSkills) {
    return (
      <div className={styles.empty}>
        {note}
        <h2>Add your skills to get recommendations</h2>
        <p>We rank jobs by the technologies you work with, so your profile needs at least one skill. Or upload your resume to rank jobs by it.</p>
        <Link to='/profile' className='button button-primary'>Add skills</Link>
      </div>
    )
  }

  return (
    <>
      {note}
      <StrengthenLink shown='fit' />
      <Results
        {...props}
        jobs={jobs}
        total={total}
        loading={loading}
        error={error}
        count={`${total} ${total === 1 ? 'job uses' : 'jobs use'} your skills, best fit first`}
        emptyMessage='No open job uses your skills with these filters. Try fewer filters, or add more skills to your profile.'
      />
    </>
  )
}

function ResumeMatches ({ chosen, onFit, ...props }: ListProps & { chosen: boolean, onFit: () => void }) {
  const { jobs, total, resume, loading, error } = useMatches({
    ...props.filters,
    limit: PAGE_SIZE,
    offset: (props.currentPage - 1) * PAGE_SIZE
  })

  if (!loading && !error && resume !== 'ready') {
    const why = resume === 'missing'
      ? <>Upload your resume on <Link to='/profile'>your profile</Link> to rank jobs by it.</>
      : <>Ranking by your resume is unavailable right now.</>
    // Not asked for by name: the fit ranking, with a line on how to get this one
    if (!chosen) return <FitRanking {...props} note={<p className={styles.subtitle}>{why} Until then, by fit score:</p>} />
    return (
      <div className={styles.empty}>
        <h2>{resume === 'missing' ? 'Upload your resume to rank jobs by it' : 'Ranking by resume is unavailable'}</h2>
        <p>{why}</p>
        <button type='button' className='button button-primary' onClick={onFit}>Rank by fit score instead</button>
      </div>
    )
  }

  return (
    <>
      <StrengthenLink shown='resume' />
      <Results
        {...props}
        jobs={jobs}
        total={total}
        loading={loading}
        error={error}
        count={`${total} ${total === 1 ? 'job' : 'jobs'} closest to your resume, best match first`}
        emptyMessage='No open job is close to your resume with these filters. Try fewer filters.'
      />
    </>
  )
}

// "Recommended for you" (#133, #233). Behind ProtectedRoute. Filters, ranking and page live in the
// URL, like the search page.
export default function RecommendationsPage () {
  const [searchParams, setSearchParams] = useSearchParams()

  const filters = Object.fromEntries(FILTER_KEYS.map((key) => [key, searchParams.get(key) ?? ''])) as SearchFilterValues
  const currentPage = Math.max(1, Number(searchParams.get('page')) || 1)
  const rankParam = searchParams.get('rank')
  const rank: Rank = rankParam === 'fit' ? 'fit' : 'resume'

  const { sources } = useSources()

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

  const handleFiltersChange = (changes: Partial<Record<FilterKey, string | null>>) => updateParams({ ...changes, page: null })
  const handleRemove = (key: FilterKey, value?: string) =>
    handleFiltersChange({ [key]: value === undefined ? null : withoutValue(filters[key], value) })
  const handleClear = () => setSearchParams(rankParam ? { rank: rankParam } : {}, { replace: true })
  const handleRank = (next: Rank) => updateParams({ rank: next, page: null })

  const handlePageChange = (page: number) => {
    updateParams({ page: page === 1 ? null : page })
    scrollToTop()
  }
  const handlePastLastPage = (totalPages: number) => updateParams({ page: totalPages > 1 ? totalPages : null })

  const listProps: ListProps = { filters, currentPage, onPastLastPage: handlePastLastPage, onPageChange: handlePageChange }

  return (
    <section className={`container ${styles.page}`}>
      <title>Recommended for you · CodeHired</title>

      <header className={styles.header}>
        <h1>Recommended for you</h1>
        <p className={styles.subtitle}>
          {rank === 'resume'
            ? <>Open jobs ranked by how close they are to your whole resume, read by a small language model CodeHired runs itself. Each still shows its fit score.</>
            : <>Every open job that uses one of your skills, ranked by how well it fits your profile: skills first, then level and workplace.</>}
          {' '}<Link to='/profile'>Edit profile</Link>
        </p>
        <div className={styles.rank} role='group' aria-label='Rank by'>
          <button type='button' className={`button ${rank === 'resume' ? 'button-primary' : 'button-secondary'}`} aria-pressed={rank === 'resume'} onClick={() => handleRank('resume')}>Matches my resume</button>
          <button type='button' className={`button ${rank === 'fit' ? 'button-primary' : 'button-secondary'}`} aria-pressed={rank === 'fit'} onClick={() => handleRank('fit')}>Fit score</button>
        </div>
      </header>

      <SearchFilters filters={filters} sources={sources} onChange={handleFiltersChange} />
      <ActiveFilters filters={filters} sources={sources} onRemove={handleRemove} onClear={handleClear} />

      {rank === 'resume'
        ? <ResumeMatches {...listProps} chosen={rankParam === 'resume'} onFit={() => handleRank('fit')} />
        : <FitRanking {...listProps} />}
    </section>
  )
}
