import { Link } from 'react-router'
import type { Job, JobFit, RecommendedJob, SavedJob } from '@codehired/shared/api'
import { formatCalendarDate, formatSalary, levelLabel, sourceLabel, technologyLabel, timeAgo, workplaceLabel } from '../utils/format.ts'
import { CompanyAvatar } from './CompanyAvatar.tsx'
import { useFromState } from '../hooks/useFromState.ts'
import { useApplicationsStore } from '../store/applicationsStore.ts'
import { statusLabel } from '../utils/applications.ts'
import { fitBand, fitReasons, listOf } from '../utils/fit.ts'
import { SaveJobButton } from './SaveJobButton.tsx'
import { SourceCredit } from './SourceCredit.tsx'
import styles from './JobCard.module.css'

const MAX_TECHNOLOGIES = 4

// A recommended job's fit: why it scored what it did, and the skills it asks for that the profile lacks
function FitWhy ({ fit }: { fit: JobFit }) {
  return (
    <div className={styles.fit}>
      <p><span className={styles.fitLabel}>Why this score:</span> {fitReasons(fit, technologyLabel)}</p>
      {fit.missingSkills.length > 0 && (
        <p><span className={styles.fitLabel}>Missing:</span> {listOf(fit.missingSkills.map(technologyLabel))}</p>
      )}
    </div>
  )
}

// A job from a list, a saved one (which can be closed), or a recommended one (with its fit score)
// `headingLevel` keeps the page's outline in order: h2 right under a page's h1, h3 under a section's h2
export function JobCard ({ job, headingLevel = 3 }: { job: Job | SavedJob | RecommendedJob, headingLevel?: 2 | 3 }) {
  // The list this card sits on, so "Back to jobs" on the job's page returns to it
  const from = useFromState()
  const Title = headingLevel === 2 ? 'h2' : 'h3'
  const salary = formatSalary(job)
  // Matched by job id only: a manual application (no jobId) for the same opening won't mark this card.
  // Empty while signed out or still loading, so the tag just appears with no layout shift (the tag row exists anyway).
  const application = useApplicationsStore((state) => state.byJob.get(job.id))
  const extraTechnologies = job.technologies.length - MAX_TECHNOLOGIES
  const fit = 'fit' in job ? job.fit : null

  return (
    <article className={styles.card}>
      <CompanyAvatar name={job.company} logoUrl={job.companyProfile?.logoUrl} />

      <div className={styles.body}>
        <header className={styles.header}>
          <Title className={styles.title}>
            {/* The link covers the whole card (see ::after in the CSS) */}
            <Link to={`/jobs/${job.id}`} state={from} className={styles.link}>{job.title}</Link>
          </Title>
          <p className={styles.meta}>
            {/* Above the card-wide link, so it opens the company page instead */}
            {job.companyProfile
              ? <Link to={`/companies/${job.companyProfile.slug}`} state={from} className={styles.company}>{job.company}</Link>
              : job.company}
            {' · '}{job.location}
            {/* Credit the source, as its terms require; the detail page links to the posting */}
            {job.source && <> · via {sourceLabel(job.source)}</>}
          </p>
        </header>

        <ul className={styles.tags} aria-label='Job details'>
          {/* Only saved jobs (GET /me/saved-jobs) can be closed */}
          {'open' in job && !job.open && <li className={`tag ${styles.closed}`}>No longer open</li>}
          {application && application.status !== 'saved' && (
            <li className={`tag ${styles.status} ${styles[application.status]}`}>
              {application.status === 'applied' ? '✓ ' : ''}{statusLabel(application.status)}
              {application.status === 'applied' && application.appliedAt && (
                <span className='visually-hidden'> on {formatCalendarDate(application.appliedAt)}</span>
              )}
            </li>
          )}
          <li className='tag tag-brand'>{workplaceLabel(job.workplace)}</li>
          <li className='tag'>{levelLabel(job.level)}</li>
          {job.technologies.slice(0, MAX_TECHNOLOGIES).map((technology) => (
            <li key={technology} className='tag'>{technologyLabel(technology)}</li>
          ))}
          {extraTechnologies > 0 && <li className='tag'>+{extraTechnologies}</li>}
        </ul>

        {fit && <FitWhy fit={fit} />}
      </div>

      <div className={styles.aside}>
        <SaveJobButton job={job} compact />
        {fit && fit.score !== null && (
          <p className={`${styles.score} ${styles[fitBand(fit.score)]}`}>
            {fit.score}<span className={styles.scoreOutOf}>/100 fit</span>
          </p>
        )}
        {salary && <p className={styles.salary}>{salary}</p>}
        <SourceCredit credit={job.source?.credit} />
        <time className={styles.date} dateTime={job.createdAt}>{timeAgo(job.createdAt)}</time>
      </div>
    </article>
  )
}
