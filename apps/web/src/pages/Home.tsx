import { useId } from 'react'
import type { FormEvent } from 'react'
import { Link, useNavigate } from 'react-router'
import { CompanyAvatar } from '../components/CompanyAvatar.tsx'
import { JobList } from '../components/JobList.tsx'
import { TECHNOLOGIES } from '../config.ts'
import { useCompanies, useJobs, useRecommendations } from '../hooks/useJobs.ts'
import { useAuthStore } from '../store/authStore.ts'
import { useProfileStore } from '../store/profileStore.ts'
import styles from './Home.module.css'
import { PageMeta } from '../components/PageMeta.tsx'

const POPULAR_TECHNOLOGIES = ['react', 'typescript', 'node', 'python', 'go', 'docker']
const LATEST_JOBS_COUNT = 5
const HIRING_COMPANIES_COUNT = 8
const RECOMMENDED_COUNT = 5

// The best-fitting jobs for a signed-in user (#133), ranked by the fit score against their
// profile. A profile without skills gets a link to add them instead: jobs are ranked by skills.
function RecommendedForYou () {
  const signedIn = useAuthStore((state) => Boolean(state.user))
  const profile = useProfileStore((state) => state.profile)
  const status = useProfileStore((state) => state.status)
  if (!signedIn || status !== 'ready') return null

  if (!profile?.skills.length) {
    return (
      <section className='container'>
        <div className={styles.callout}>
          <div>
            <h2>Get jobs picked for you</h2>
            <p>Add your skills to your profile, and the jobs that fit you best show up here, ranked by fit.</p>
          </div>
          <Link to='/profile' className='button button-primary'>Add your skills</Link>
        </div>
      </section>
    )
  }

  return <RecommendedList />
}

function RecommendedList () {
  const { jobs, total, loading, error } = useRecommendations({ limit: RECOMMENDED_COUNT, offset: 0 })

  return (
    <section className={`container ${styles.forYou}`}>
      <header className={styles.sectionHeader}>
        <div>
          <h2>Recommended for you</h2>
          <p className={styles.sectionNote}>
            Ranked by fit with your skills, level and workplace · <Link to='/profile'>Edit profile</Link>
          </p>
        </div>
        {total > RECOMMENDED_COUNT && <Link to='/recommendations' className={styles.viewAll}>All {total} recommendations →</Link>}
      </header>
      <JobList
        jobs={jobs}
        loading={loading}
        error={error}
        emptyMessage='No open job uses your skills right now. Try adding more skills to your profile.'
      />
    </section>
  )
}

// The companies with the most open jobs. Hidden until there are some, and on errors (the job
// list above already reports those).
function HiringCompanies () {
  const { companies } = useCompanies({ limit: HIRING_COMPANIES_COUNT })
  if (companies.length === 0) return null

  return (
    <section className={`container ${styles.companies}`}>
      <header className={styles.sectionHeader}>
        <h2>Companies hiring now</h2>
      </header>
      <ul className={styles.companyList}>
        {companies.map((company) => (
          <li key={company.id}>
            <Link to={`/companies/${company.slug}`} className={styles.company}>
              <CompanyAvatar name={company.name} logoUrl={company.logoUrl} size='sm' />
              <span className={styles.companyText}>
                <span className={styles.companyName}>{company.name}</span>
                <span className={styles.companyJobs}>
                  {company.openJobs} open {company.openJobs === 1 ? 'job' : 'jobs'}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function HomePage () {
  const id = useId()
  const navigate = useNavigate()
  const { jobs, loading, error } = useJobs({ limit: LATEST_JOBS_COUNT, offset: 0 })

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = String(new FormData(event.currentTarget).get('text') ?? '').trim()
    navigate(text ? `/search?${new URLSearchParams({ text })}` : '/search')
  }

  return (
    <>
      <PageMeta
        title='CodeHired · Developer jobs'
        description='Search programming jobs from company career pages and job boards, ranked by how well they fit your skills. Get alerts for new matches and track your applications.'
      />
      <section className={styles.hero}>
        <div className='container'>
          <p className={styles.eyebrow}>Jobs for developers, by a developer</p>
          <h1 className={styles.title}>
            Ship your next <span className={styles.highlight}>job</span>.
          </h1>
          <p className={styles.lead}>
            Search US programming jobs from company career pages and trusted job boards by stack,
            level and workplace, then apply on the original posting.
          </p>

          <form className={styles.search} role='search' onSubmit={handleSubmit}>
            <label htmlFor={`${id}-text`} className='visually-hidden'>Search jobs</label>
            <input
              id={`${id}-text`}
              className='input'
              type='search'
              name='text'
              placeholder='Try "frontend", "Python" or a company name'
              autoComplete='off'
            />
            <button type='submit' className={`button button-primary ${styles.searchButton}`}>Search jobs</button>
          </form>

          <ul className={styles.chips} aria-label='Popular technologies'>
            {TECHNOLOGIES.filter(({ value }) => POPULAR_TECHNOLOGIES.includes(value)).map(({ value, label }) => (
              <li key={value}>
                <Link to={`/search?technology=${encodeURIComponent(value)}`} className={styles.chip}>
                  {label}<span className='visually-hidden'> jobs</span>
                </Link>
              </li>
            ))}
          </ul>

          <p className={styles.sample}>
            <Link to='/demo'>See the AI agent on a sample resume →</Link>
            <span> A fit check, gap questions, a cover letter and a tailored resume, no sign-up.</span>
          </p>
        </div>
      </section>

      <RecommendedForYou />

      <section className='container'>
        <header className={styles.sectionHeader}>
          <h2>Latest jobs</h2>
          <Link to='/search' className={styles.viewAll}>View all jobs →</Link>
        </header>
        <JobList jobs={jobs} loading={loading} error={error} emptyMessage='No jobs have been posted yet.' />
      </section>

      <HiringCompanies />
    </>
  )
}
