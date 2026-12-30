import { Link } from 'react-router'
import { PageMeta } from '../components/PageMeta.tsx'
import styles from './Privacy.module.css'

export const PRIVACY_UPDATED = '2026-12-29'
export const PRIVACY_CONTACT = 'codehired.alerts@gmail.com'

// The date as the page shows it, "December 20, 2026", so the two can't disagree
const updatedLabel = new Date(`${PRIVACY_UPDATED}T00:00:00Z`).toLocaleDateString('en-US', {
  year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'
})

// The privacy policy (#165). Every line describes what the code does today: when a feature changes
// what it stores or sends, change this page and the date with it.
export default function PrivacyPage () {
  return (
    <article className={`container ${styles.page}`}>
      <PageMeta
        title='Privacy · CodeHired'
        description='What CodeHired stores about you, which services see it, and how to download or delete it.'
      />

      <header className={styles.header}>
        <h1>Privacy</h1>
        <p className={styles.updated}>
          Last updated <time dateTime={PRIVACY_UPDATED}>{updatedLabel}</time>
        </p>
        <p className={styles.lead}>
          CodeHired is a personal, non-commercial portfolio project by Daniel Pino. This page says what it
          stores about you, which outside services see any of it, and how to download or delete it. It doesn't
          sell your data, show ads or share your data with anyone beyond the services named here.
        </p>
      </header>

      <section className={styles.section}>
        <h2>Browsing without an account</h2>
        <ul>
          <li>
            You can search and read every job without signing up. CodeHired stores nothing about you for that.
          </li>
          <li>
            Page views are counted with Vercel Web Analytics, which uses no cookies.
          </li>
          <li>
            Your browser keeps your last search and scroll positions in session storage, for this tab only. They
            never leave your browser.
          </li>
          <li>
            Your IP address is used to limit how many requests one visitor can make. Those counts are kept in
            server memory for at most 15 minutes, not in the database. Vercel, which hosts the site, keeps its usual
            request logs.
          </li>
          <li>
            A search by <strong>Meaning</strong> turns what you typed into a list of numbers, on CodeHired's own
            server with the same small model as your resume's numbers (below), to find the jobs closest to it. The
            numbers aren't stored, and the text isn't sent to any outside service.
          </li>
        </ul>
      </section>

      <section className={styles.section}>
        <h2>Your account</h2>
        <ul>
          <li>
            Your name and email address, and whether and when you verified the address. Verification links are
            stored only as a one-way hash, work once and expire after 24 hours.
          </li>
          <li>
            Your password is never stored: only an argon2id hash of it, which can check a password but can't be
            turned back into one.
          </li>
          <li>
            Signing in sets one cookie, <code>codehired_session</code>, which keeps you signed in for up to 7 days.
            Page scripts can't read it. It is the only cookie CodeHired sets.
          </li>
        </ul>
      </section>

      <section className={styles.section}>
        <h2>What you choose to add</h2>
        <ul>
          <li>
            <strong>Your profile:</strong> headline, location, bio, skills (and other skills you type in), years of experience, the levels and
            workplaces you want, and links to your GitHub, LinkedIn, portfolio and resume.
          </li>
          <li>
            <strong>Your work authorization</strong>, only if you choose to say it: US citizen, permanent resident, other
            authorization to work, or that you need visa sponsorship. It starts as "Prefer not to say", and CodeHired
            never guesses it from your resume, name or anything else. It's used for one thing: your own fit checks and
            daily jobs compare it, on CodeHired's own server, with what a posting requires. It's never sent to an AI
            model, shown to employers or written in the server's logs, and digest emails quote what the posting says,
            never your answer. You can clear it on your profile at any time, and it's deleted with your account.
          </li>
          <li>
            <strong>Your resume file</strong> (PDF or Word, up to 5 MB) is kept in a private Vercel Blob store.
            Only you can download it, through your account. CodeHired also stores the text it reads from the file,
            to suggest skills for your profile and for the AI features below. Uploading a new file deletes the
            old one.
          </li>
          <li>
            <strong>Your resume's numbers:</strong> to rank jobs by your resume on{' '}
            <Link to='/recommendations'>Recommendations</Link>, CodeHired turns the resume's text into a list of 384
            numbers that describe what it's about. A small open model (all-MiniLM-L6-v2) does this on CodeHired's own
            server, so the text isn't sent to any outside service for it. The numbers are stored with your account.
            They're made when you upload a file (or, for a resume uploaded before this feature, the first time it's
            used), made again when you upload a new one, and deleted when you remove your resume or delete your
            account.
          </li>
          <li>
            <strong>Answers you give</strong> when tailoring an application or strengthening your resume ("Have
            you used Kubernetes? Where?"), so the next one can use them. Answering the same question again replaces
            the old answer.
          </li>
          <li>
            <strong>Job postings you paste:</strong> some job sites share only a short preview, so you can paste the
            full description from the employer's posting. It's stored for you alone, with the requirements the AI
            read in it, and used only for your own fit check and tailoring for that job. It's never added to the job,
            shown to anyone else, used in lists or search, or written in the server's logs. You can replace or remove
            it on the job's page at any time, and it's deleted with your account, or when CodeHired deletes the job
            some time after it closes.
          </li>
          <li><strong>Saved jobs</strong> and the <strong>applications</strong> you track: company, title, link, status, dates and your notes.</li>
          <li><strong>Job alerts:</strong> the searches you save and how often you want an email about them.</li>
          <li>
            <strong>The daily digest:</strong> whether you want it by email and how often, and which jobs each
            digest listed.
          </li>
        </ul>
        <p>All of it stays until you change or delete it, or delete your account.</p>
      </section>

      <section className={styles.section}>
        <h2>Emails</h2>
        <p>
          When you create an account, CodeHired emails you a link to verify your address, and another one each
          time you ask for a new link. Otherwise it emails you only if you turn on a job alert or the digest
          email, and only once your address is verified. They are sent through Google's Gmail API from{' '}
          {PRIVACY_CONTACT}, an account made just for CodeHired. Every alert and digest email has a link that
          turns it off without signing in. There are no newsletters or marketing emails.
        </p>
      </section>

      <section className={styles.section}>
        <h2>AI features</h2>
        <p>Some features send text to an AI model. This is exactly what each one sends:</p>
        <ul>
          <li>
            <strong>Job summaries</strong> send the job posting to Google's Gemini. Nothing about you.
          </li>
          <li>
            <strong>Am I a good fit?</strong> sends the job posting, or the text you pasted in its place, and only
            that, to Groq, which reads what the job requires. Your profile (with your location and work authorization) and the degree in the resume
            you reviewed are compared with that on CodeHired's own server, and never sent to the model.
          </li>
          <li>
            <strong>The daily digest</strong> works the same way: models read the job postings, and your profile
            and your degree are compared with them in code.
          </li>
          <li>
            <strong>Tailor my application</strong> sends your resume (as you reviewed it on your profile, or the
            file's text if you haven't), the skills on your profile, your answers to its questions and the job
            posting (or the text you pasted in its place) to Groq, to write a cover letter and suggest resume changes. Contact details are taken out first.
            The result isn't stored: you copy or download what you want.
          </li>
          <li>
            <strong>Strengthen my resume</strong> sends the same resume, skills and answers to Groq, with the titles
            and technologies of the jobs recommended for you (not their descriptions), to suggest resume changes for
            those jobs. The result isn't stored either.
          </li>
          <li>
            <strong>The assistant</strong> sends your messages to Groq, with what its tools look up for you: job
            listings, your tracked applications (with your notes) and your skills when you ask how well you fit
            a job. Chats aren't stored on CodeHired's servers: the browser tab keeps the conversation until you close
            it, sign out or start a new one. CodeHired keeps only how many messages you sent each day, for the daily
            limit. The assistant can't save anything for you without your confirmation.
          </li>
        </ul>
        <p>
          When you download or copy a tailored or strengthened resume or cover letter, CodeHired counts what you did
          with each suggestion: kept it, edited it (only how many characters changed) or turned it down. If you rate
          a result or a fit check with a thumb up or down, it keeps that choice and the reason you pick. These counts
          hold no text from your resume or letter and nothing that says who you are; they show which prompts work, and
          are deleted after a year.
        </p>
        <p>
          Groq says it doesn't keep what it's sent, apart from logs kept up to 30 days when it investigates abuse
          or outages. AI answers can be wrong: check them before you rely on them.
        </p>
      </section>

      <section className={styles.section}>
        <h2>Errors</h2>
        <p>
          When the server fails, the error and where it happened in the code go to Sentry. Who you are, your
          cookies, request headers, request bodies and query strings are not sent.
        </p>
      </section>

      <section className={styles.section}>
        <h2>Where it's kept</h2>
        <p>
          Your account and everything you add live in a Turso database. The site, your resume file and the
          analytics run on Vercel. The services that see some of it are the ones named above: Vercel, Turso,
          Groq, Google (Gemini and Gmail) and Sentry.
        </p>
      </section>

      <section className={styles.section}>
        <h2>The jobs</h2>
        <p>
          Jobs come from public company career boards and job board APIs, listed on{' '}
          <Link to='/sources'>Data sources</Link>. When you apply, you leave CodeHired for the original posting,
          and that site's own privacy policy applies to what you send it.
        </p>
      </section>

      <section className={styles.section}>
        <h2>Download or delete your data</h2>
        <ul>
          <li>See and edit your profile on <Link to='/profile'>Profile</Link>, where you can also download or remove your resume file.</li>
          <li>Export your applications as a CSV file from <Link to='/applications'>Applications</Link>.</li>
          <li>Remove job alerts and turn off the digest on <Link to='/account'>Account</Link>.</li>
          <li>
            Delete your account on <Link to='/account'>Account</Link>. It deletes your resume file and every row
            stored for you at once: profile, resume text and its numbers, answers, pasted postings, saved jobs, applications, alerts and digests.
            Emails already sent stay in your inbox, and the logs of the services above expire on their own.
          </li>
        </ul>
        <p>
          There's no one-click export of everything yet. For a copy of all your data, or any question about
          this page, write to <a href={`mailto:${PRIVACY_CONTACT}`}>{PRIVACY_CONTACT}</a>.
        </p>
      </section>

      <section className={styles.section}>
        <h2>Changes</h2>
        <p>When CodeHired starts storing or sending something new, this page and its date will be updated.</p>
      </section>
    </article>
  )
}
