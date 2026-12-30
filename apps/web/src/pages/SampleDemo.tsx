import { useState } from 'react'
import { Link } from 'react-router'
import { FitCheckResultView } from '../components/FitCheck.tsx'
import { PageMeta } from '../components/PageMeta.tsx'
import { TailoringResult } from '../components/TailorApplication.tsx'
import { providerName, SAMPLE, sampleDraft, type SampleDemo } from '../sample/sampleDemo.ts'
import { useAuthStore } from '../store/authStore.ts'
import { formatDate, formatSalary, levelLabel, technologyLabel, workplaceLabel } from '../utils/format.ts'
import styles from './SampleDemo.module.css'

// "Try it with a sample resume" (#230): what the agent does, on a fictional resume and a real
// posting, from results saved ahead of time. Nothing here calls the agent or the model, so the page
// works signed out, while the AI features are paused (#220) and when the day's model budget is spent.

const list = (items: string[], conjunction = 'or') =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`

function Step ({ number, title, lead, children }: { number: number, title: string, lead: string, children: React.ReactNode }) {
  const id = `step-${number}`
  return (
    <section className={styles.step} aria-labelledby={id}>
      <h2 id={id} className={styles.stepTitle}>
        <span className={styles.stepNumber} aria-hidden='true'>{number}</span>
        {title}
      </h2>
      <p className={styles.lead}>{lead}</p>
      {children}
    </section>
  )
}

function Inputs ({ sample }: { sample: SampleDemo }) {
  const { job, profile } = sample
  const salary = formatSalary(job)
  const name = sample.resume.reviewed.resume.name
  return (
    <div className={styles.inputs}>
      <section className={styles.card} aria-labelledby='sample-resume'>
        <h3 id='sample-resume' className={styles.cardTitle}>The resume <span className={styles.tag}>Fictional</span></h3>
        <p className={styles.cardNote}>
          {name} is made up: the resume comes from CodeHired's evaluation set. Their profile asks
          for {list(profile.levels.map((l) => levelLabel(l).toLowerCase()))} jobs, {list(profile.workplaces.map((w) => workplaceLabel(w).toLowerCase()))}.
        </p>
        {/* It scrolls, so it takes focus: keyboard users can scroll it too */}
        <pre className={styles.resume} tabIndex={0} role='region' aria-label={`${name}'s resume`}>{sample.resume.text}</pre>
      </section>

      <section className={styles.card} aria-labelledby='sample-job'>
        <h3 id='sample-job' className={styles.cardTitle}>The job <span className={styles.tag}>Real posting</span></h3>
        <p className={styles.jobTitle}>{job.title}</p>
        <p className={styles.jobMeta}>
          {job.company} · {job.location} · {workplaceLabel(job.workplace)} · {levelLabel(job.level)}
          {salary && <> · {salary}</>}
        </p>
        <ul className={styles.technologies} aria-label='Technologies'>
          {job.technologies.map((slug) => <li key={slug}>{technologyLabel(slug)}</li>)}
        </ul>
        <p className={styles.cardNote}>
          Read from CodeHired{job.postedAt && <> (posted {formatDate(job.postedAt)})</>}; it may have closed since.{' '}
          <Link to={`/jobs/${job.id}`}>Open it on CodeHired</Link>
          {job.sourceUrl && <> · <a href={job.sourceUrl} target='_blank' rel='noreferrer noopener'>the original posting</a></>}
        </p>
      </section>
    </div>
  )
}

function Questions ({ sample }: { sample: SampleDemo }) {
  return (
    <ol className={styles.questions}>
      {sample.questions.map((question) => (
        <li key={question.topic} className={styles.question}>
          <p>
            {question.question}
            {!question.required && <span className={styles.optional}>Nice to have</span>}
          </p>
          {question.quote && <blockquote className={styles.quote}>“{question.quote}”</blockquote>}
          {question.answer
            ? <p className={styles.answer}><span className={styles.answerLabel}>Sample answer</span>{question.answer}</p>
            : <p className={styles.skipped}>Skipped: the candidate leaves it empty, so it stays a gap.</p>}
        </li>
      ))}
    </ol>
  )
}

export default function SampleDemoPage ({ sample = SAMPLE }: { sample?: SampleDemo }) {
  const signedIn = useAuthStore((state) => Boolean(state.user))
  // Built once: the editor keeps its own edits from there
  const [draft] = useState(() => sampleDraft(sample))
  const provider = providerName(sample.endpoint)
  const answered = sample.questions.filter((q) => q.answer).length

  return (
    <article className={`container ${styles.page}`}>
      <PageMeta
        title='See the AI agent on a sample resume · CodeHired'
        description="A fit check, gap questions, a cover letter and a tailored resume for a fictional developer and a real posting: CodeHired's AI agent, from a saved run."
      />

      <header className={styles.header}>
        <p className={styles.eyebrow}>Sample, no sign-up</p>
        <h1 className={styles.title}>See the AI agent on a sample resume</h1>
        <p className={styles.intro}>
          A fictional developer and a real job from CodeHired. The agent checks the fit, asks about the skills the
          resume doesn't show, then writes a cover letter and tailors the resume, citing a line of the resume or an
          answer for every claim. Two checks remove whatever they can't trace. Each step is what the candidate sees on
          CodeHired.
        </p>
        <p className={styles.saved} role='note'>
          <span className={styles.badge}>Saved example</span>
          These results came from one real run of <code>{sample.model}</code> on {provider} on{' '}
          <time dateTime={sample.generatedAt}>{formatDate(sample.generatedAt)}</time>, saved ahead of time. Nothing on
          this page calls the model, so it works signed out and while the AI features are paused.
        </p>
        <nav aria-label='Steps' className={styles.steps}>
          <a href='#step-1'>Resume and job</a>
          <a href='#step-2'>Fit check</a>
          <a href='#step-3'>Gap questions</a>
          <a href='#step-4'>Letter and resume</a>
        </nav>
      </header>

      <Step number={1} title='The resume and the job' lead='What the agent starts from: the resume, the profile and the posting.'>
        <Inputs sample={sample} />
      </Step>

      <Step
        number={2}
        title='Fit check'
        lead='One model call reads the posting’s requirements, each quoted word for word; code compares them with the profile and gives the score.'
      >
        <div className={styles.panel}>
          <FitCheckResultView
            sample
            result={sample.fitCheck}
            hint='Checked against the sample profile. A quote that isn’t in the description word for word is dropped.'
          />
        </div>
      </Step>

      <Step
        number={3}
        title='Gap questions'
        lead={`A question for each skill the posting asks for that the resume doesn’t show, made in code. The candidate answered ${answered} of ${sample.questions.length}; answers become facts the letter may cite.`}
      >
        <div className={styles.panel}>
          <Questions sample={sample} />
        </div>
      </Step>

      <Step
        number={4}
        title='Cover letter and tailored resume'
        lead='The writer cites a resume line or an answer for every part; code checks the numbers, names and skills, then a verifier model checks each claim against its sources. Open “From your resume” under a paragraph to see them.'
      >
        <div className={styles.panel}>
          <TailoringResult result={sample.tailoring} draft={draft} />
        </div>
      </Step>

      <footer className={styles.footer}>
        <h2 className={styles.footerTitle}>Try it on your own resume</h2>
        <p>
          {signedIn
            ? <>Upload your resume on your <Link to='/profile'>profile</Link>, then open any job and choose “Tailor my application”.</>
            : <><Link to='/register'>Create a free account</Link>, upload your resume, then open any job and choose “Tailor my application”.</>}
          {' '}Or <Link to='/search'>search the jobs</Link>.
        </p>
        <p className={styles.small}>
          Made with {sample.modelRequests} model requests ({sample.tokens.toLocaleString('en-US')} tokens) by{' '}
          <code>uv run sample-demo</code>, from the evaluation case <code>{sample.case}</code>.
        </p>
      </footer>
    </article>
  )
}
