import { useId, useMemo, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import type { FitCheckResult, FitFinding, FitTopic } from '../services/agent.ts'
import { useFitCheck } from '../hooks/useFitCheck.ts'
import { feedbackTarget, type FeedbackTarget } from '../services/feedback.ts'
import { useAuthStore } from '../store/authStore.ts'
import { loginPath } from '../utils/auth.ts'
import { levelLabel, technologyLabel, workplaceLabel } from '../utils/format.ts'
import { RateResult } from './RateResult.tsx'
import styles from './FitCheck.module.css'

const TOPIC_LABELS: Record<FitTopic, string> = {
  salary: 'salary',
  work_authorization: 'visa or work authorization',
  location: 'where you must live',
  office_days: 'office days',
  experience: 'years of experience'
}

// "salary, office days and years of experience"
const listOf = (items: string[], conjunction = 'and') =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`

// A requirement with its sentence from the posting. Text only: React escapes it.
// `sample`: the candidate is made up, so nothing asks the reader to add what is missing
function FindingItem ({ finding, sample }: { finding: FitFinding, sample: boolean }) {
  const needs = sample ? null : finding.needs
  return (
    <li className={styles.finding}>
      <p>
        <strong>{finding.requirement}</strong>
        {finding.deal_breaker && <span className={styles.dealBreaker}>Deal-breaker</span>}
        {!finding.required && <span className={styles.optional}>Nice to have</span>}
      </p>
      <blockquote className={styles.quote}>“{finding.quote}”</blockquote>
      {finding.compared && (
        <p className={styles.compared}>Your {finding.compared.source}: {finding.compared.text}</p>
      )}
      {needs === 'resume_review' && (
        <p className={styles.compared}><Link to='/profile/resume'>Review your resume</Link> to check this.</p>
      )}
      {needs === 'resume_upload' && (
        <p className={styles.compared}><Link to='/profile'>Upload your resume</Link> and review it to check this.</p>
      )}
      {needs === 'location' && (
        <p className={styles.compared}><Link to='/profile#location'>Add your location</Link> to check this.</p>
      )}
      {needs === 'work_authorization' && (
        <p className={styles.compared}><Link to='/profile#work-authorization'>Add your work authorization</Link> to check this.</p>
      )}
    </li>
  )
}

function Section ({ title, children }: { title: string, children: ReactNode }) {
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {children}
    </section>
  )
}

// A fit check's result: the verdict, the score and the quoted requirements. Also shown by the
// sample demo (#230), from a saved result, as a `sample` with its own `hint`.
// `feedback`: where a thumb up or down on the check is recorded, anonymously (#234); none in the demo
export function FitCheckResultView ({ result, hint, feedback, sample = false }: { result: FitCheckResult, hint?: ReactNode, feedback?: FeedbackTarget, sample?: boolean }) {
  // What the posting requires comes before what it would only like
  const afterHire = result.findings.filter((f) => f.after_hire)
  const toCheck = result.findings.filter((f) => f.candidate === 'unknown' && !f.after_hire).sort((a, b) => Number(b.required) - Number(a.required))
  const gaps = result.findings.filter((f) => f.candidate === 'gap')
  const helps = result.findings.filter((f) => f.candidate === 'meets')
  const levelGap = result.wanted_levels.length > 0 && result.level_match !== 'match' && result.level_match !== 'unknown'
  const workplaceGap = result.wanted_workplaces.length > 0 && result.workplace_match === 'mismatch'
  const hasGaps = gaps.length > 0 || result.missing_skills.length > 0 || levelGap || workplaceGap

  return (
    <div className={styles.result}>
      <p className={styles.verdict}>
        <span className={`${styles.badge} ${styles[result.verdict]}`}>{result.verdict_label}</span>
        <span className={styles.score}>
          {result.score === null ? 'No fit score' : `Fit score ${result.score}/100`}
        </span>
      </p>
      <ul className={styles.reasons}>
        {result.reasons.map((reason) => <li key={reason}>{reason}</li>)}
      </ul>

      {toCheck.length > 0 && (
        <Section title='Requirements to check'>
          <ul className={styles.findings}>
            {toCheck.map((finding, index) => <FindingItem key={index} finding={finding} sample={sample} />)}
          </ul>
        </Section>
      )}

      {hasGaps && (
        <Section title='Your gaps'>
          {result.missing_skills.length > 0 && (
            <p>Skills the job uses that your profile doesn't list: {listOf(result.missing_skills.map(technologyLabel))}.</p>
          )}
          {levelGap && (
            <p>The job is {levelLabel(result.job_level)}; you're looking for {listOf(result.wanted_levels.map(levelLabel), 'or')}.</p>
          )}
          {workplaceGap && (
            <p>The job is {workplaceLabel(result.job_workplace)}; you want {listOf(result.wanted_workplaces.map(workplaceLabel), 'or')}.</p>
          )}
          {gaps.length > 0 && (
            <ul className={styles.findings}>
              {gaps.map((finding, index) => <FindingItem key={index} finding={finding} sample={sample} />)}
            </ul>
          )}
        </Section>
      )}

      {(helps.length > 0 || result.matched_skills.length > 0) && (
        <Section title='What helps you'>
          {result.matched_skills.length > 0 && (
            <p>Your skills the job uses: {listOf(result.matched_skills.map(technologyLabel))}.</p>
          )}
          {helps.length > 0 && (
            <ul className={styles.findings}>
              {helps.map((finding, index) => <FindingItem key={index} finding={finding} sample={sample} />)}
            </ul>
          )}
        </Section>
      )}

      {afterHire.length > 0 && (
        <Section title="To earn after you're hired">
          <ul className={styles.findings}>
            {afterHire.map((finding, index) => <FindingItem key={index} finding={finding} sample={sample} />)}
          </ul>
        </Section>
      )}

      {result.not_stated.length > 0 && (
        <p className={styles.notStated}>
          The posting doesn't mention {listOf(result.not_stated.map((topic) => TOPIC_LABELS[topic]))}.
        </p>
      )}

      {result.read_from === 'preview' && !result.nothing_to_compare && (
        <p className={styles.notStated}>
          This check read only the short preview, so the full posting may ask for more. Paste its description above to check all of it.
        </p>
      )}
      {result.read_from === 'pasted' && <p className={styles.notStated}>This check read the text you pasted.</p>}

      {/* No model read an empty preview: there is no reading to rate */}
      {feedback && !result.nothing_to_compare && <RateResult target={feedback} question='Was this check right?' />}

      <p className={styles.hint}>
        {hint ?? (result.nothing_to_compare ? 'No AI was used: there was nothing in the preview for it to read.' : (
          <>
            AI reads the posting; CodeHired compares it with your <Link to='/profile'>profile</Link> and the degree in the
            resume you reviewed, without sending them to the AI.
            Every requirement is quoted from the description; still, read the posting before you apply.
          </>
        ))}
      </p>
    </div>
  )
}

// "Am I a good fit?" on a job page: the agent reads the posting against the user's profile and
// answers with a verdict, the fixed-rule fit score and the requirements it found, each quoted.
export function FitCheck ({ jobId }: { jobId: string }) {
  const user = useAuthStore((state) => state.user)
  const authStatus = useAuthStore((state) => state.status)
  const location = useLocation()
  const { status, result, error, check } = useFitCheck(jobId)
  const feedback = useMemo(() => (result ? feedbackTarget('fit-check', result) : undefined), [result])
  const titleId = useId()
  const loading = status === 'loading'

  // Nothing until GET /auth/me answers, so a signed-in user never sees the sign-in link flash
  if (authStatus === 'loading') return null

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <div className={styles.heading}>
        <h2 id={titleId} className={styles.title}>Fit check</h2>
        {user && status !== 'done' && (
          <button type='button' className='button button-secondary' onClick={check} disabled={loading}>
            {loading ? 'Checking…' : status === 'error' ? 'Try again' : 'Am I a good fit?'}
          </button>
        )}
      </div>

      {!user && (
        <p className={styles.hint}>
          <Link to={loginPath(location)}>Sign in</Link> to compare this posting with your profile: deal-breakers such as
          citizenship, clearance or office days, quoted from the description, and the skills you're missing.
          {' '}<Link to='/demo'>See a sample check</Link>.
        </p>
      )}
      {user && status === 'idle' && (
        <p className={styles.hint}>
          Deal-breakers such as citizenship, clearance or office days, quoted from the description, and how the job
          matches the skills in your profile. Takes a few seconds.
        </p>
      )}

      {/* Always rendered, so screen readers announce the result once it is in */}
      <div aria-live='polite' aria-busy={loading}>
        {result && <FitCheckResultView result={result} feedback={feedback} />}
      </div>

      {error && <p role='alert' className={styles.error}>{error}</p>}
    </section>
  )
}
