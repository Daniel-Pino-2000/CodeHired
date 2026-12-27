import { type ReactNode, useId } from 'react'
import { Link, useSearchParams } from 'react-router'
import type { DigestJob, FitVerdict } from '@codehired/shared/api'
import { DigestSaves } from '../components/DigestSaves.tsx'
import { DigestSettings } from '../components/DigestSettings.tsx'
import { JobCard } from '../components/JobCard.tsx'
import { JobList } from '../components/JobList.tsx'
import { AGENT_URL } from '../config.ts'
import { useToday } from '../hooks/useJobs.ts'
import styles from './Today.module.css'

interface SectionProps {
  title: string
  intro: string
  jobs: DigestJob[]
  note?: (job: DigestJob) => ReactNode
}

// One section of the digest: each job's card, then what put it in this section
function Section ({ title, intro, jobs, note }: SectionProps) {
  const headingId = useId()
  if (jobs.length === 0) return null
  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <h2 id={headingId}>{title}</h2>
      <p className={styles.intro}>{intro}</p>
      <ul className={styles.list}>
        {jobs.map((job) => (
          <li key={job.id} className={styles.item}>
            <JobCard job={job} />
            {note && <div className={styles.note}>{note(job)}</div>}
          </li>
        ))}
      </ul>
    </section>
  )
}

const VERDICTS: Record<FitVerdict, string> = {
  strong: 'Strong fit',
  possible: 'Possible fit',
  stretch: 'Stretch',
  not_a_fit: 'Not a fit'
}

const Quote = ({ label, quote }: { label: string, quote: string }) => (
  <p><span className={styles.noteLabel}>{label}</span> <q>{quote}</q></p>
)

// "Today" (#134): the new jobs first seen in the last day (or week) that use the profile's skills
// (and match a saved search, when the user has any), sorted by what each posting's quoted
// requirements say about the profile, then the saves the digest email suggested. The agent reads
// each posting once for every user; nothing here calls a model. Behind ProtectedRoute.
export default function TodayPage () {
  const [searchParams, setSearchParams] = useSearchParams()
  const days = searchParams.get('days') === '7' ? 7 : 1
  const { digest, loading, error } = useToday(days)

  const setDays = (value: 1 | 7) => setSearchParams(value === 7 ? { days: '7' } : {}, { replace: true })
  const empty = digest && digest.worthApplying.length + digest.ruledOut.length + digest.notChecked.length === 0

  return (
    <section className={`container ${styles.page}`}>
      <title>Today · CodeHired</title>

      <header className={styles.header}>
        <h1>New for you</h1>
        <p className={styles.subtitle}>
          Jobs CodeHired found in the {days === 7 ? 'last week' : 'last day'} that use your skills
          {digest && digest.savedSearches > 0 && <> and match one of your <Link to='/account'>saved searches</Link></>}, checked
          against what each posting asks for. <Link to='/recommendations'>Everything recommended for you</Link>
        </p>
        <div className={styles.range} role='group' aria-label='How far back'>
          <button type='button' className={`button ${days === 1 ? 'button-primary' : 'button-secondary'}`} aria-pressed={days === 1} onClick={() => setDays(1)}>Last day</button>
          <button type='button' className={`button ${days === 7 ? 'button-primary' : 'button-secondary'}`} aria-pressed={days === 7} onClick={() => setDays(7)}>Last week</button>
        </div>
      </header>

      {digest?.needsSkills
        ? (
          <div className={styles.empty}>
            <h2>Add your skills first</h2>
            <p>New jobs are picked by the technologies you work with, so your profile needs at least one skill.</p>
            <Link to='/profile' className='button button-primary'>Add skills</Link>
          </div>
          )
        : (error || !digest)
            ? <JobList jobs={[]} loading={loading} error={error} />
            : (
              <>
                {empty && (
                  <div className={styles.empty}>
                    <h2>Nothing new for you yet</h2>
                    <p>
                      {digest.total === 0
                        ? `No new job in the ${days === 7 ? 'last week' : 'last day'} uses your skills.`
                        : 'The new jobs that use your skills aren\'t a good fit for your profile.'}
                      {' '}<Link to='/recommendations'>See every recommended job</Link>
                    </p>
                  </div>
                )}
                <Section
                  title='Worth applying to'
                  intro='A good fit, and nothing quoted from the posting rules you out.'
                  jobs={digest.worthApplying}
                  note={(job) => (
                    <>
                      <p><span className={styles.noteLabel}>{job.verdict ? VERDICTS[job.verdict] : ''}</span>{job.toCheck.length === 0 ? ': nothing in the posting rules you out.' : ', if you meet these:'}</p>
                      {job.toCheck.map((requirement) => (
                        <Quote key={requirement.quote} label='Check first:' quote={requirement.quote} />
                      ))}
                    </>
                  )}
                />
                <Section
                  title='Looks good, but...'
                  intro="A good fit score, but the posting asks for something your profile doesn't have."
                  jobs={digest.ruledOut}
                  note={(job) => job.ruledOutBy && <Quote label='The posting says:' quote={job.ruledOutBy.quote} />}
                />
                <Section
                  title='Not checked yet'
                  intro="A good fit score; the agent hasn't read these postings yet. Open one to check your fit."
                  jobs={digest.notChecked}
                />
                {/* Confirming goes through the agent, which runs in development and on Vercel (#127) */}
                {AGENT_URL !== null && <DigestSaves saves={digest.toConfirm} />}
              </>
              )}

      <aside className={styles.email} aria-label='Digest email'>
        <DigestSettings />
      </aside>
    </section>
  )
}
