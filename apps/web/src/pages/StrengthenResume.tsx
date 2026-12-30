import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { AiPausedNotice } from '../components/AiPausedNotice.tsx'
import { RateResult } from '../components/RateResult.tsx'
import { GapQuestionsForm, LoadedTailoredResume, RemovedByChecks } from '../components/TailoredResume.tsx'
import tailorStyles from '../components/TailorApplication.module.css'
import { useStrengthening } from '../hooks/useTailoring.ts'
import type { TargetDemand, TargetRoles } from '../services/agent.ts'
import { feedbackTarget } from '../services/feedback.ts'
import { useAiPaused } from '../store/aiStatusStore.ts'
import { levelLabel } from '../utils/format.ts'
import profileStyles from './Profile.module.css'
import styles from './StrengthenResume.module.css'

// Technologies listed in "What they ask for"
const MAX_DEMAND = 12
const RESUME_CHANGED = 'Your resume changed since this was written. Strengthen it again to download it.'

// How many target jobs must ask for a technology for it to count as a gap worth learning: two,
// unless there are only one or two jobs (the agent asks its questions by the same rule)
const least = (targets: TargetRoles) => (targets.jobs.length >= 3 ? 2 : 1)

function where (item: TargetDemand) {
  if (item.found_in.length > 0) return `On your resume: ${item.found_in.join('; ')}`
  if (item.answered) return 'In your answers'
  return 'Not on your resume'
}

// What the target jobs ask for, most asked first, and where the resume shows it. What only one of
// several jobs asks for is listed on one line
function Demand ({ targets }: { targets: TargetRoles }) {
  const total = targets.jobs.length
  const shown = targets.demand.filter((d) => d.jobs >= least(targets)).slice(0, MAX_DEMAND)
  const others = targets.demand.filter((d) => !shown.includes(d))
  return (
    <section className={styles.targets} aria-labelledby='strengthen-demand'>
      <h2 id='strengthen-demand' className={styles.heading}>What your top {total} recommended {total === 1 ? 'job asks' : 'jobs ask'} for</h2>
      <ul className={styles.demand}>
        {shown.map((item) => (
          <li key={item.topic} className={item.found_in.length > 0 || item.answered ? undefined : styles.missing}>
            <span className={styles.skill}>{item.label}</span>
            <span className={styles.count}>{item.jobs} of {total} jobs</span>
            <span className={styles.where}>{where(item)}</span>
          </li>
        ))}
      </ul>
      {others.length > 0 && (
        <p className={tailorStyles.hint}>
          Fewer of them ask for {others.map((d) => d.label).join(', ')}.
        </p>
      )}
      <details className={styles.jobs}>
        <summary>The {total} {total === 1 ? 'job' : 'jobs'}</summary>
        <ol>
          {targets.jobs.map((job) => (
            <li key={job.id}>
              <Link to={`/jobs/${job.id}`}>{job.title}</Link> at {job.company}, {levelLabel(job.level)}
            </li>
          ))}
        </ol>
      </details>
    </section>
  )
}

// Gaps worth learning: what several target jobs ask for that nothing the user gave shows. The
// resume never claims them
function WorthLearning ({ targets }: { targets: TargetRoles }) {
  const gaps = targets.demand.filter((d) => d.found_in.length === 0 && !d.answered && d.jobs >= least(targets))
  if (gaps.length === 0) return null
  return (
    <section className={tailorStyles.section} aria-labelledby='strengthen-gaps'>
      <h3 id='strengthen-gaps' className={tailorStyles.sectionTitle}>Gaps worth learning</h3>
      <p className={tailorStyles.hint}>
        Your target jobs ask for these, and nothing in your resume or your answers shows them, so your resume doesn't
        claim them. Learning one could open more of these jobs to you.
      </p>
      <ul className={styles.gaps}>
        {gaps.map((gap) => (
          <li key={gap.topic}><span className={styles.skill}>{gap.label}</span> {gap.jobs} of {targets.jobs.length} jobs</li>
        ))}
      </ul>
    </section>
  )
}

// "Strengthen my resume for my target roles" (#135): no one job, but the jobs CodeHired recommends
// for the profile. What they ask for and the gap questions come first (no model call); then the
// full resume with checked changes, in the same editor and downloads as tailoring for one job.
// Behind ProtectedRoute, and only where the agent is set up.
export default function StrengthenResumePage () {
  const { step, asked, questions, result, error, start, write, edit } = useStrengthening()
  // A new key for each result, so its feedback is its own (#234)
  const feedback = useMemo(() => (result ? feedbackTarget('strengthen', result) : undefined), [result])
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const paused = useAiPaused()

  // What the target jobs ask for is read on arrival: it calls no model. Not while the AI features
  // are paused (#220): the page shows why instead
  useEffect(() => {
    if (paused) return
    // On a timer, so React's second run of effects in development starts it only once
    const timer = setTimeout(() => { void start() }, 0)
    return () => clearTimeout(timer)
  }, [start, paused])

  async function submit (event: FormEvent) {
    event.preventDefault()
    const given = Object.fromEntries(questions.map((q) => [q.topic, answers[q.topic] ?? q.answer ?? '']))
    await write(given)
  }

  const busy = step === 'asking' || step === 'writing'
  const targets = result?.targets ?? asked?.targets ?? null

  return (
    <section className={`container ${profileStyles.page}`}>
      <title>Strengthen my resume · CodeHired</title>
      <header className={profileStyles.header}>
        <p className={styles.back}><Link to='/profile'>← Your profile</Link></p>
        <h1>Strengthen my resume for my target roles</h1>
        <p className={profileStyles.subtitle}>
          Your target roles are the jobs CodeHired <Link to='/recommendations'>recommends for your profile</Link>: its
          skills, levels and workplaces. This reads what the top ten ask for, asks about what your resume doesn't show,
          then suggests changes that bring out what you already have. It suggests; it never adds: every line comes from
          your resume or your answers.
        </p>
      </header>

      {paused && <AiPausedNotice />}
      <div className={styles.body} aria-live='polite' aria-busy={busy} hidden={paused}>
        {step === 'asking' && <p className={tailorStyles.hint}>Reading your target roles…</p>}

        {error && step === 'idle' && (
          <div className={styles.failed}>
            <p role='alert' className={tailorStyles.error}>{error}</p>
            <div className={styles.actions}>
              <button type='button' className='button button-secondary' onClick={() => { void start() }}>Try again</button>
              <Link to='/profile' className='button button-secondary'>Edit your profile</Link>
            </div>
          </div>
        )}

        {targets && step !== 'asking' && step !== 'idle' && <Demand targets={targets} />}

        {(step === 'questions' || step === 'writing') && (
          <section className={tailorStyles.panel} aria-labelledby='strengthen-questions'>
            <h2 id='strengthen-questions' className={tailorStyles.title}>A few questions first</h2>
            <GapQuestionsForm
              questions={questions}
              answers={answers}
              onChange={setAnswers}
              onSubmit={submit}
              busy={busy}
              none='Your resume already names every technology several of these jobs ask for. Nothing to ask.'
              submitLabel={step === 'writing' ? 'Writing and checking…' : 'Strengthen my resume'}
            />
            {error && <p role='alert' className={tailorStyles.error}>{error}</p>}
            {step === 'questions' && (
              <p className={tailorStyles.hint}>Uses your <Link to='/profile'>uploaded resume</Link>; takes about a minute.</p>
            )}
          </section>
        )}

        {step === 'done' && result && (
          <div className={tailorStyles.result}>
            <WorthLearning targets={result.targets} />
            <LoadedTailoredResume result={result} title='Your strengthened resume' fileName='resume-strengthened' changed={RESUME_CHANGED} goal='your target jobs' label='Strengthened' feedback={feedback} />
            <RemovedByChecks result={result} />
            {feedback && <RateResult target={feedback} />}
            <p className={tailorStyles.hint}>
              Written by AI from your resume and your answers only; every change shows the lines it came from, and two
              checks removed anything they couldn't trace. Your own edits aren't checked. What you write isn't saved or
              sent: download what you want to keep, and read it before you use it. When you download or copy, CodeHired counts which suggestions you kept, edited or turned down, without your name or any text. <button type='button' className={tailorStyles.link} onClick={edit}>Change my answers</button>
            </p>
          </div>
        )}
      </div>
    </section>
  )
}
