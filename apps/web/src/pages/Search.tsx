import { useEffect, useId } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ActiveFilters } from '../components/ActiveFilters.tsx'
import { AlertButton } from '../components/AlertButton.tsx'
import { JobList } from '../components/JobList.tsx'
import { Pagination } from '../components/Pagination.tsx'
import { SearchFilters } from '../components/SearchFilters.tsx'
import { AGENT_URL, PAGE_SIZE, RELEVANCE_SORT, SORTS } from '../config.ts'
import type { FilterKey, SearchFilterValues } from '../config.ts'
import { useJobs, useSources } from '../hooks/useJobs.ts'
import { errorStatus } from '../services/api.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { withoutValue } from '../utils/filterList.ts'
import { FILTER_KEYS, usedFilters } from '../utils/filterLabels.ts'
import { updatedAgo } from '../utils/format.ts'
import { saveLastSearch } from '../utils/lastSearch.ts'
import styles from './Search.module.css'
import { scrollToTop } from '../utils/scroll.ts'
import { PageMeta } from '../components/PageMeta.tsx'

// All search state lives in the URL, so results can be shared, bookmarked and survive a reload
export default function SearchPage () {
  const sortId = useId()
  const aiPaused = useAiPaused()
  const [searchParams, setSearchParams] = useSearchParams()

  const filters = Object.fromEntries(FILTER_KEYS.map((key) => [key, searchParams.get(key) ?? ''])) as SearchFilterValues
  const sort = searchParams.get('sort') ?? ''
  const currentPage = Math.max(1, Number(searchParams.get('page')) || 1)

  // A text search is ranked by relevance unless another order is picked; "Best match" only
  // exists while there is text to match. The default order stays out of the URL.
  const isTextSearch = Boolean(filters.text.trim())
  const sortOptions = isTextSearch ? [RELEVANCE_SORT, ...SORTS] : SORTS
  const defaultSort = isTextSearch ? RELEVANCE_SORT.value : 'newest'
  const activeSort = sortOptions.some((option) => option.value === sort) ? sort : defaultSort

  // Search by meaning (#233): the jobs a small language model CodeHired runs itself finds closest
  // to the text, fused with the keyword matches. Only with text; keyword search stays the default.
  const semantic = isTextSearch && searchParams.get('mode') === 'semantic'

  const { jobs, total, loading, error } = useJobs({
    ...filters,
    sort: semantic ? null : activeSort,
    mode: semantic ? 'semantic' : null,
    limit: PAGE_SIZE,
    offset: (currentPage - 1) * PAGE_SIZE
  })

  const { sources, updatedAt } = useSources()

  // Remembered for "Jobs" in the header and "Back to jobs" (see utils/lastSearch.ts). "Clear all"
  // lands here too, so it clears the remembered search as well.
  const search = searchParams.toString()
  useEffect(() => {
    saveLastSearch(search ? `?${search}` : '')
  }, [search])

  const totalPages = Math.ceil(total / PAGE_SIZE)

  // What "Notify me" saves: the filters in use, not the order or the page
  const alertFilters = usedFilters(filters)
  const alertKey = JSON.stringify(alertFilters)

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

  // A page past the end (an old link, or fewer jobs since) shows the last page instead of an empty
  // list. Only once this page's results are in: `total` belongs to them then.
  const pastLastPage = !loading && !error && currentPage > Math.max(totalPages, 1)
  useEffect(() => {
    if (!pastLastPage) return
    setSearchParams((params) => {
      if (totalPages > 1) params.set('page', String(totalPages))
      else params.delete('page')
      return params
    }, { replace: true })
  }, [pastLastPage, totalPages, setSearchParams])

  // Any change of filters or order starts again from the first page
  const handleFiltersChange = (changes: Partial<Record<FilterKey | 'sort', string | null>>) => updateParams({ ...changes, page: null })
  // With a value, removes just that one from a filter with several (the others stay)
  const handleRemove = (key: FilterKey, value?: string) =>
    handleFiltersChange({ [key]: value === undefined ? null : withoutValue(filters[key], value) })
  // Clears the filters, keeps the order
  const handleClear = () => setSearchParams(sort ? { sort } : {}, { replace: true })
  const handleMode = (mode: 'semantic' | null) => updateParams({ mode, page: null })

  const handlePageChange = (page: number) => {
    updateParams({ page: page === 1 ? null : page })
    scrollToTop()
  }

  return (
    <section className={`container ${styles.page}`}>
      <PageMeta
        title={filters.text ? `"${filters.text}" jobs · CodeHired` : 'Search jobs · CodeHired'}
        description={filters.text
          ? `${filters.text} jobs from company career pages and job boards. Filter by technology, level, remote or US state, salary and posting date.`
          : 'Search programming jobs by keyword, technology, level, remote or US state, salary and posting date, from company career pages and job boards.'}
      />

      <header className={styles.header}>
        <h1>Find your next role</h1>
        <p className={styles.subtitle}>Search by keyword, technology, level, place, date and salary.</p>
        {updatedAt && (
          <p className={styles.updated}>
            Updated <time dateTime={updatedAt}>{updatedAgo(updatedAt)}</time> from{' '}
            <Link to='/sources'>these sources</Link>
          </p>
        )}
      </header>

      <SearchFilters filters={filters} sources={sources} onChange={handleFiltersChange} />
      <ActiveFilters filters={filters} sources={sources} onRemove={handleRemove} onClear={handleClear} />

      <div className={styles.results}>
        <div className={styles.summary}>
          <p className={styles.count} aria-live='polite'>
            {!error && !loading && `${total} ${total === 1 ? 'job' : 'jobs'} found`}
          </p>
          <AlertButton key={alertKey} filters={alertFilters} />
        </div>

        {isTextSearch && (
          <div className={styles.mode} role='group' aria-label='Match the text by'>
            <button type='button' className={`button ${semantic ? 'button-secondary' : 'button-primary'}`} aria-pressed={!semantic} onClick={() => handleMode(null)}>Keywords</button>
            <button type='button' className={`button ${semantic ? 'button-primary' : 'button-secondary'}`} aria-pressed={semantic} onClick={() => handleMode('semantic')}>Meaning</button>
          </div>
        )}

        {/* By meaning, the closest jobs come first: there is no other order */}
        {!semantic && (
        <div className={styles.sort}>
          <label htmlFor={sortId}>Sort by</label>
          <select
            id={sortId}
            className='select'
            value={activeSort}
            onChange={(event) => handleFiltersChange({ sort: event.target.value === defaultSort ? null : event.target.value })}
          >
            {sortOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        )}
      </div>

      {semantic && errorStatus(error) === 503
        ? (
          <div className={styles.unavailable} role='status'>
            <p>{error?.message}</p>
            <button type='button' className='button button-secondary' onClick={() => handleMode(null)}>Search by keywords</button>
          </div>
          )
        : <JobList jobs={jobs} loading={loading} error={error} headingLevel={2} emptyMessage={semantic ? 'No job is close to this text with these filters.' : undefined} />}
      {/* No jobs: the assistant can search in other words. The terms only fill in a draft (#184) */}
      {AGENT_URL !== null && !aiPaused && !loading && !error && jobs.length === 0 && (
        <p className={styles.askAssistant}>
          Not finding it?{' '}
          <Link to={filters.text.trim() ? `/assistant?${new URLSearchParams({ q: filters.text.trim() })}` : '/assistant'}>
            Ask the assistant
          </Link>
        </p>
      )}

      <Pagination currentPage={currentPage} totalPages={totalPages} onPageChange={handlePageChange} />
    </section>
  )
}
