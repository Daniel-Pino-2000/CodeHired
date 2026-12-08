import { useParams, useSearchParams } from 'react-router'
import { CompanyAvatar } from '../components/CompanyAvatar.tsx'
import { JobList } from '../components/JobList.tsx'
import { Pagination } from '../components/Pagination.tsx'
import { PAGE_SIZE } from '../config.ts'
import { useCompany, useJobs } from '../hooks/useJobs.ts'
import { errorStatus } from '../services/api.ts'
import { BackToJobs } from '../components/BackToJobs.tsx'
import NotFoundPage from './NotFound.tsx'
import styles from './Company.module.css'
import { scrollToTop } from '../utils/scroll.ts'
import { PageMeta } from '../components/PageMeta.tsx'

const ATS_NAMES: Record<string, string> = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', smartrecruiters: 'SmartRecruiters', workable: 'Workable' }

const hostname = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

export default function CompanyPage () {
  // The route always has one
  const { slug = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const currentPage = Math.max(1, Number(searchParams.get('page')) || 1)

  const { company, loading, error } = useCompany(slug)
  // The company's open jobs, through the same listing (and paging) as the search page
  const jobs = useJobs({ company: slug, limit: PAGE_SIZE, offset: (currentPage - 1) * PAGE_SIZE })

  if (errorStatus(error) === 404) return <NotFoundPage message="We don't know this company yet." />

  const handlePageChange = (page: number) => {
    setSearchParams(page === 1 ? {} : { page: String(page) }, { replace: true })
    scrollToTop()
  }

  return (
    <section className={`container ${styles.page}`}>
      <BackToJobs className={styles.back} />

      {error && <p role='alert' className={styles.error}>Couldn't load this company: {error.message}</p>}
      {loading && !company && <div className={styles.skeleton} role='status' aria-busy='true' aria-label='Loading company' />}

      {company && (
        <>
          <PageMeta
            title={`Jobs at ${company.name} · CodeHired`}
            description={company.openJobs === 0
              ? `${company.name} has no open programming jobs on CodeHired right now.`
              : `${company.openJobs} open programming ${company.openJobs === 1 ? 'job' : 'jobs'} at ${company.name}, with salaries, tech stacks and a link to apply at the source.`}
          />
          <header className={styles.header}>
            <CompanyAvatar name={company.name} logoUrl={company.logoUrl} size='lg' />
            <div className={styles.heading}>
              <h1 className={styles.title}>{company.name}</h1>
              <p className={styles.meta}>
                {company.openJobs === 0
                  ? 'No open jobs right now'
                  : `${company.openJobs} open ${company.openJobs === 1 ? 'job' : 'jobs'}`}
                {company.website && (
                  <>
                    {' · '}
                    <a href={company.website} target='_blank' rel='noopener noreferrer'>{hostname(company.website)} ↗</a>
                  </>
                )}
              </p>
              {company.ats && (
                <p className={styles.note}>
                  Jobs straight from {company.name}'s own careers board on {ATS_NAMES[company.ats] ?? company.ats}
                </p>
              )}
            </div>
          </header>
        </>
      )}

      {((company?.openJobs ?? 0) > 0 || jobs.loading) && (
        <>
          <JobList jobs={jobs.jobs} loading={jobs.loading} error={jobs.error} headingLevel={2} />
          <Pagination currentPage={currentPage} totalPages={Math.ceil(jobs.total / PAGE_SIZE)} onPageChange={handlePageChange} />
        </>
      )}
    </section>
  )
}
