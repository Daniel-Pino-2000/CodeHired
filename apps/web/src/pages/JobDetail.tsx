import { Link, useParams } from 'react-router'
import { useState, type ReactNode } from 'react'
import type { JobDetail as JobDetailData } from '@codehired/shared/api'
import { errorStatus } from '../services/api.ts'
import { useJob } from '../hooks/useJobs.ts'
import { useReturnAfterApply } from '../hooks/useReturnAfterApply.ts'
import {
  daysSince,
  employmentTypeLabel,
  formatDate,
  formatSalary,
  levelLabel,
  salaryNote,
  sourceLabel,
  technologyLabel,
  timeAgo,
  workplaceLabel
} from '../utils/format.ts'
import { AGENT_URL } from '../config.ts'
import { AiPausedNotice } from '../components/AiPausedNotice.tsx'
import { AISummary } from '../components/AISummary.tsx'
import { ApplicationPrompt } from '../components/ApplicationPrompt.tsx'
import { CompanyAvatar } from '../components/CompanyAvatar.tsx'
import { FitCheck } from '../components/FitCheck.tsx'
import { PastePosting } from '../components/PastePosting.tsx'
import { TailorApplication } from '../components/TailorApplication.tsx'
import { SaveJobButton } from '../components/SaveJobButton.tsx'
import { SourceCredit } from '../components/SourceCredit.tsx'
import { BackToJobs } from '../components/BackToJobs.tsx'
import NotFoundPage from './NotFound.tsx'
import styles from './JobDetail.module.css'
import { PageMeta } from '../components/PageMeta.tsx'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { jobDescription } from '../utils/meta.ts'

interface ExternalLinkProps {
  href: string
  className?: string
  onClick?: () => void
  children: ReactNode
}

// Links to postings on other sites. The sources' terms ask for a plain followed link (no
// rel="nofollow"), and `noopener` keeps the other site from reaching back into this tab.
function ExternalLink ({ href, className, onClick, children }: ExternalLinkProps) {
  return (
    <a href={href} className={className} target='_blank' rel='noopener noreferrer' onClick={onClick}>
      {children}
    </a>
  )
}

// From this many days on, a job whose source never reports closings carries a warning (#364)
const MAY_HAVE_CLOSED_AFTER_DAYS = 7

export default function JobDetailPage () {
  // The route always has one
  const { id = '' } = useParams()
  const { job, loading, error } = useJob(id)

  if (errorStatus(error) === 404) return <NotFoundPage message="This job doesn't exist or was removed." />

  return (
    <article className={`container ${styles.page}`}>
      <BackToJobs className={styles.back} />

      {error && <p role='alert' className={styles.error}>Couldn't load this job: {error.message}</p>}
      {loading && <div className={styles.skeleton} role='status' aria-busy='true' aria-label='Loading job' />}

      {/* Keyed so the "Did you apply?" state never carries over to another job */}
      {job && !loading && <JobDetail key={job.id} job={job} />}
    </article>
  )
}

// The source's formatting when it sent HTML, otherwise the plain text split into paragraphs.
// `descriptionHtml` comes from the API already sanitized with a strict allowlist (no scripts,
// event handlers, styles or images; links only to http(s) and mailto), so it is inserted as is.
// The sanitizing happens on the server so it is done once, tested once, and the browser does not
// download a sanitizer.
function Description ({ job }: { job: JobDetailData }) {
  if (job.descriptionHtml) {
    return <div className={styles.prose} dangerouslySetInnerHTML={{ __html: job.descriptionHtml }} />
  }
  return job.description.split('\n\n').map((paragraph, index) => (
    <p key={index}>{paragraph}</p>
  ))
}

function JobDetail ({ job }: { job: JobDetailData }) {
  const { source } = job
  const publisher = source && sourceLabel(source)
  const applying = useReturnAfterApply()
  const aiPaused = useAiPaused()
  const age = daysSince(job.createdAt)
  // Goes up with every change to the pasted posting, so a fit check of the old text goes away
  const [postingVersion, setPostingVersion] = useState(0)

  return (
    <>
      <PageMeta title={`${job.title} at ${job.company} · CodeHired`} description={jobDescription(job)} />

      <header className={styles.header}>
        <CompanyAvatar name={job.company} logoUrl={job.companyProfile?.logoUrl} size='lg' />
        <div className={styles.heading}>
          <h1 className={styles.title}>{job.title}</h1>
          <p className={styles.meta}>
            {job.companyProfile
              ? <Link to={`/companies/${job.companyProfile.slug}`} className={styles.company}>{job.company}</Link>
              : job.company}
            {' · '}{job.location} · <time dateTime={job.createdAt}>Posted {timeAgo(job.createdAt)}</time>
          </p>
          {/* Required by the sources' terms: name the source and link back to the original posting */}
          {source && (
            <p className={styles.source}>
              Found on <ExternalLink href={source.url}>{publisher}</ExternalLink>
              {source.credit && <> <SourceCredit credit={source.credit} className={styles.credit} /></>}
            </p>
          )}
        </div>
        <div className={styles.actions}>
          <SaveJobButton job={job} />
          {/* Applications happen on the original posting; jobs created here (the local demo data)
              have none */}
          {source
            ? <ExternalLink href={source.url} className='button button-primary' onClick={applying.onApply}>Apply on {publisher} ↗</ExternalLink>
            : <p className={styles.sample}>Sample job: there is no posting to apply to</p>}
        </div>
      </header>

      {/* Before the fit check and the tailoring, which would be wasted on a job that is gone */}
      {source && !job.reportsClosing && age >= MAY_HAVE_CLOSED_AFTER_DAYS && (
        <p className={styles.mayHaveClosed}>
          Posted {age} days ago on {publisher}. It may have closed: <ExternalLink href={source.url}>check the posting</ExternalLink> before you tailor your resume.
        </p>
      )}

      <ApplicationPrompt job={job} asking={applying.asking} onDismiss={applying.dismiss} />

      {/* Only where the agent service runs: in development and on Vercel (#127). While the AI
          features are paused, one notice in place of all three (#220) */}
      {AGENT_URL !== null && aiPaused && <AiPausedNotice />}
      {AGENT_URL !== null && !aiPaused && source && publisher && job.previewOnly && (
        <PastePosting jobId={job.id} publisher={publisher} url={source.url} onChange={() => setPostingVersion((version) => version + 1)} />
      )}
      {AGENT_URL !== null && !aiPaused && <FitCheck key={postingVersion} jobId={job.id} />}
      {/* Only fills in a draft: each message counts against the daily limit, so the user sends it (#184) */}
      {AGENT_URL !== null && !aiPaused && (
        <p className={styles.askAssistant}>
          <Link to={`/assistant?${new URLSearchParams({ job: String(job.id) })}`}>Ask the assistant about this job →</Link>
        </p>
      )}
      {AGENT_URL !== null && !aiPaused && <TailorApplication jobId={job.id} />}

      <AISummary jobId={job.id} />

      <div className={styles.layout}>
        <section className={styles.description}>
          <h2>About the role</h2>
          <Description job={job} />
          {/* Some sources only give a snippet: the rest is on the posting */}
          {source && job.descriptionIsSnippet && (
            <p>
              <ExternalLink href={source.url} className={styles.readMore}>
                Read the full description on {publisher} ↗
              </ExternalLink>
            </p>
          )}
        </section>

        <aside className={styles.summary} aria-label='Job summary'>
          <dl>
            <div>
              <dt>Salary</dt>
              <dd>
                {formatSalary(job) ?? 'Not disclosed'}
                {salaryNote(job) && <small>{salaryNote(job)}</small>}
              </dd>
            </div>
            <div>
              <dt>Workplace</dt>
              <dd>{workplaceLabel(job.workplace)}</dd>
            </div>
            <div>
              <dt>Level</dt>
              <dd>{levelLabel(job.level)}</dd>
            </div>
            <div>
              <dt>Contract</dt>
              <dd>{employmentTypeLabel(job.employmentType)}</dd>
            </div>
            {/* Only some sources state a deadline (USAJobs); the job is no longer listed after it */}
            {job.closesAt && (
              <div>
                <dt>Apply by</dt>
                <dd><time dateTime={job.closesAt}>{formatDate(job.closesAt)}</time></dd>
              </div>
            )}
          </dl>

          {job.technologies.length > 0 && (
            <>
              <h2 className={styles.summaryTitle}>Tech stack</h2>
              <ul className={styles.tags}>
                {job.technologies.map((technology) => (
                  <li key={technology}>
                    <Link to={`/search?technology=${encodeURIComponent(technology)}`} className='tag tag-brand'>
                      {technologyLabel(technology)}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}

          {/* The same opening found on other sources (see deduplication in the README) */}
          {job.alsoPostedOn.length > 0 && (
            <>
              <h2 className={styles.summaryTitle}>Also posted on</h2>
              <ul className={styles.sources}>
                {job.alsoPostedOn.map((other) => (
                  <li key={other.url}>
                    <ExternalLink href={other.url}>{sourceLabel(other)}</ExternalLink>
                  </li>
                ))}
              </ul>
            </>
          )}
        </aside>
      </div>
    </>
  )
}
