import { useEffect, useState } from 'react'
import type { FeedbackOutcomeDay, FeedbackPart, FeedbackStats, ModelCallStats } from '@codehired/shared/api'
import { PageMeta } from '../components/PageMeta.tsx'
import { asError, errorStatus, getJson } from '../services/api.ts'
import { rangeDays } from '../utils/days.ts'
import NotFoundPage from './NotFound.tsx'
import styles from './AdminAi.module.css'

// /admin/ai (#232): the agent's model calls in production, from the anonymous call rows
// (docs/agent.md, "Monitoring"). Admins only: the API answers 404 to anyone else, and so does
// this page. Nothing links here.

const RANGES = [7, 30, 90] as const

const FEATURE_LABELS: Record<string, string> = {
  chat: 'Chat',
  'fit-check': 'Fit check',
  'tailor-questions': 'Tailoring questions',
  tailor: 'Tailoring',
  strengthen: 'Strengthen',
  'resume-parse': 'Resume reading',
  'digest-read': 'Digest reading'
}
const featureLabel = (feature: string) => FEATURE_LABELS[feature] ?? feature

const PART_LABELS: Record<FeedbackPart, string> = {
  replace: 'Reworded lines',
  add: 'New lines',
  skills: 'Skills lists',
  paragraph: 'Letter paragraphs',
  letter: 'Whole letters'
}
// The suggestions of the resume: what "acceptance" is about
const SUGGESTION_PARTS = new Set<FeedbackPart>(['replace', 'add', 'skills'])

const percent = (share: number) => `${Math.round(share * 1000) / 10}%`
const seconds = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`)
const count = (value: number) => value.toLocaleString('en-US')

interface DayBarsProps {
  label: string
  days: string[]
  values: Map<string, number>
  // A reference line (a limit or a budget), drawn when given
  limit?: { value: number, label: string }
  // The top of the scale, when several charts share one
  max?: number
  format?: (value: number) => string
}

// One series of bars, a day each, on a shared baseline. Each bar says its day and value on hover;
// the table under the chart holds the same numbers.
function DayBars ({ label, days, values, limit, max: sharedMax, format = count }: DayBarsProps) {
  const width = 720
  const height = 120
  const top = 14
  const max = sharedMax ?? Math.max(1, limit?.value ?? 0, ...values.values())
  const slot = width / days.length
  const bar = Math.max(2, slot - 2)
  const y = (value: number) => top + (height - top) * (1 - value / max)

  return (
    <figure className={styles.chart}>
      <svg viewBox={`0 0 ${width} ${height}`} role='img' aria-label={label} preserveAspectRatio='none'>
        <line x1={0} x2={width} y1={height} y2={height} className={styles.baseline} />
        {limit && (
          <g>
            <line x1={0} x2={width} y1={y(limit.value)} y2={y(limit.value)} className={styles.limit} />
            <text x={4} y={y(limit.value) - 4} className={styles.limitLabel}>{limit.label}</text>
          </g>
        )}
        {days.map((day, i) => {
          const value = values.get(day) ?? 0
          return (
            <g key={day}>
              {value > 0 && (
                <rect x={i * slot + 1} y={y(value)} width={bar} height={height - y(value)} rx={Math.min(2, bar / 2)} className={styles.bar} />
              )}
              {/* The hover target is the whole day's column, taller than the bar */}
              <rect x={i * slot} y={0} width={slot} height={height} className={styles.hit}>
                <title>{`${day}: ${format(value)}`}</title>
              </rect>
            </g>
          )
        })}
      </svg>
      <figcaption className={styles.axis}>
        <span>{days[0]}</span>
        <span>{days[days.length - 1]}</span>
      </figcaption>
    </figure>
  )
}

interface Tally {
  feature: string
  promptVersion: string
  part: FeedbackPart
  kept: number
  edited: number
  rejected: number
  regenerated: number
  editDistance: number
}

// The days' rows summed by `key`, in the order first seen
function tally (rows: FeedbackOutcomeDay[], key: (row: FeedbackOutcomeDay) => string): Map<string, Tally> {
  const sums = new Map<string, Tally>()
  for (const row of rows) {
    const k = key(row)
    const sum = sums.get(k) ?? { feature: row.feature, promptVersion: row.promptVersion, part: row.part, kept: 0, edited: 0, rejected: 0, regenerated: 0, editDistance: 0 }
    sums.set(k, sum)
    sum.kept += row.kept
    sum.edited += row.edited
    sum.rejected += row.rejected
    sum.regenerated += row.regenerated
    sum.editDistance += row.editDistance
  }
  return sums
}

// Kept as written or edited, of every suggestion the users downloaded
const acceptance = (t: Tally) => {
  const all = t.kept + t.edited + t.rejected
  return all ? (t.kept + t.edited) / all : null
}

const byVersion = (a: { feature: string, promptVersion: string }, b: { feature: string, promptVersion: string }) =>
  a.feature.localeCompare(b.feature) || a.promptVersion.localeCompare(b.promptVersion, 'en', { numeric: true })

// How users treat the suggestions (#234): acceptance by prompt version over time, every part's
// outcomes, and the thumbs with their reasons
function Feedback ({ feedback, range }: { feedback: FeedbackStats, range: string[] }) {
  const suggestions = feedback.outcomes.filter((row) => SUGGESTION_PARTS.has(row.part))
  const versions = [...tally(suggestions, (r) => `${r.feature} ${r.promptVersion}`).values()].sort(byVersion)
  const parts = [...tally(feedback.outcomes, (r) => `${r.feature} ${r.promptVersion} ${r.part}`).values()].sort(byVersion)
  const ratings = new Map<string, { feature: string, promptVersion: string, up: number, down: number, invented: number, generic: number, tone: number }>()
  for (const r of feedback.ratings) {
    const key = `${r.feature} ${r.promptVersion}`
    const sum = ratings.get(key) ?? { feature: r.feature, promptVersion: r.promptVersion, up: 0, down: 0, invented: 0, generic: 0, tone: 0 }
    ratings.set(key, sum)
    sum.up += r.up
    sum.down += r.down
    sum.invented += r.reasons.invented
    sum.generic += r.reasons.generic
    sum.tone += r.reasons.tone
  }

  return (
    <>
      <h2>How users treat the suggestions</h2>
      <p className={styles.note}>
        Recorded when a user downloads or copies a tailored or strengthened document: each suggestion kept as
        written, edited (by how many characters) or turned down. Acceptance is kept plus edited, of all of them.
        No text and no user; kept for a year.
      </p>
      {versions.length === 0 && <p className={styles.note}>No suggestions downloaded in these days.</p>}
      {versions.map(({ feature, promptVersion }) => {
        const perDay = new Map([...tally(suggestions.filter((r) => r.feature === feature && r.promptVersion === promptVersion), (r) => r.day)]
          .flatMap(([day, t]) => { const share = acceptance(t); return share === null ? [] : [[day, share] as const] }))
        const label = `${featureLabel(feature)}, prompt v${promptVersion}: suggestions accepted per day`
        return (
          <div key={`${feature} ${promptVersion}`} className={styles.multiple}>
            <h3>{featureLabel(feature)}, prompt v{promptVersion}: accepted</h3>
            <DayBars label={label} days={range} values={perDay} max={1} format={percent} />
          </div>
        )
      })}
      {parts.length > 0 && (
        <table className={styles.table}>
          <caption className='visually-hidden'>Outcomes by prompt version and kind of suggestion</caption>
          <thead>
            <tr>
              <th scope='col'>Feature</th>
              <th scope='col'>Prompt</th>
              <th scope='col'>Kind</th>
              <th scope='col'>Kept</th>
              <th scope='col'>Edited</th>
              <th scope='col'>Turned down</th>
              <th scope='col'>Written again</th>
              <th scope='col'>Accepted</th>
              <th scope='col'>Mean edit</th>
            </tr>
          </thead>
          <tbody>
            {parts.map((t) => {
              const share = acceptance(t)
              return (
                <tr key={`${t.feature} ${t.promptVersion} ${t.part}`}>
                  <th scope='row'>{featureLabel(t.feature)}</th>
                  <td>v{t.promptVersion}</td>
                  <td>{PART_LABELS[t.part] ?? t.part}</td>
                  <td>{count(t.kept)}</td>
                  <td>{count(t.edited)}</td>
                  <td>{count(t.rejected)}</td>
                  <td>{count(t.regenerated)}</td>
                  <td>{share === null ? '–' : percent(share)}</td>
                  <td>{t.edited ? `${Math.round(t.editDistance / t.edited)} chars` : '–'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      <h2>Thumbs up and down</h2>
      <p className={styles.note}>On tailored and strengthened results and fit checks, with the reason picked for a thumb down.</p>
      {ratings.size === 0
        ? <p className={styles.note}>No thumbs in these days.</p>
        : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope='col'>Feature</th>
                <th scope='col'>Prompt</th>
                <th scope='col'>Up</th>
                <th scope='col'>Down</th>
                <th scope='col'>Invented something</th>
                <th scope='col'>Too generic</th>
                <th scope='col'>Wrong tone</th>
              </tr>
            </thead>
            <tbody>
              {[...ratings.values()].sort(byVersion).map((r) => (
                <tr key={`${r.feature} ${r.promptVersion}`}>
                  <th scope='row'>{featureLabel(r.feature)}</th>
                  <td>v{r.promptVersion}</td>
                  <td>{count(r.up)}</td>
                  <td>{count(r.down)}</td>
                  <td>{count(r.invented)}</td>
                  <td>{count(r.generic)}</td>
                  <td>{count(r.tone)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          )}
      {ratings.size > 0 && (
        <p className={styles.note}>
          Turn the "invented something" reports into eval cases with <code>uv run feedback-candidates</code> (docs/agent_eval.md).
        </p>
      )}
    </>
  )
}

export default function AdminAiPage () {
  const [days, setDays] = useState<number>(30)
  const [stats, setStats] = useState<ModelCallStats | null>(null)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    getJson<ModelCallStats>(`/admin/ai?days=${days}`, { signal: controller.signal })
      .then((data) => { setStats(data); setError(null) })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(asError(err)) })
    return () => controller.abort()
  }, [days])

  if (errorStatus(error) === 404) return <NotFoundPage />

  const range = stats ? rangeDays(stats.since, stats.days) : []
  const features = stats ? [...stats.features].sort((a, b) => b.calls - a.calls) : []
  const tokens = new Map(stats?.tokensPerDay.map((d) => [d.day, d.tokens]) ?? [])
  const requests = new Map(stats?.tokensPerDay.map((d) => [d.day, d.calls]) ?? [])
  const calls = stats?.features.reduce((sum, f) => sum + f.calls, 0) ?? 0
  // One scale for every feature's chart, so their heights compare
  const callsMax = Math.max(1, ...(stats?.perDay.map((d) => d.calls) ?? []))
  const documentKinds = [...new Map((stats?.removals ?? []).map((r) => [`${r.feature} v${r.promptVersion}`, r])).values()]
    .map(({ feature, promptVersion }) => ({ feature, version: promptVersion }))
  const removalsMax = Math.max(0.1, ...(stats?.removals.map((r) => r.verifierRemoved / r.documents) ?? []))
  const errors = stats?.features.reduce((sum, f) => sum + f.errorShare * f.calls, 0) ?? 0
  const limited = stats?.features.reduce((sum, f) => sum + f.rateLimitShare * f.calls, 0) ?? 0

  return (
    <section className={`container ${styles.page}`}>
      <PageMeta title='Model calls · CodeHired admin' description='The agent’s model calls in production.'/>
      <header className={styles.header}>
        <h1>Model calls</h1>
        <p className={styles.lead}>
          One anonymous row per model call the agent made: no prompt or answer text, no resume and no
          user. Kept for 90 days.
        </p>
        <div className={styles.ranges} role='group' aria-label='Days shown'>
          {RANGES.map((value) => (
            <button
              key={value}
              type='button'
              className={`button ${value === days ? 'button-primary' : ''}`}
              aria-pressed={value === days}
              onClick={() => setDays(value)}
            >
              {value} days
            </button>
          ))}
        </div>
      </header>

      {error && <p role='alert' className={styles.error}>Couldn't load the calls: {error.message}</p>}
      {!stats && !error && <div className={styles.skeleton} role='status' aria-busy='true' aria-label='Loading the calls' />}

      {stats && (
        <>
          <dl className={styles.tiles}>
            <div><dt>Calls</dt><dd>{count(calls)}</dd></div>
            <div><dt>Errors</dt><dd>{calls ? percent(errors / calls) : '–'}</dd></div>
            <div><dt>Rate-limited</dt><dd>{calls ? percent(limited / calls) : '–'}</dd></div>
            <div>
              <dt>Requests, last 24 hours</dt>
              <dd>{count(stats.last24Hours.calls)} of {count(stats.modelRequestsPerDay)}</dd>
            </div>
          </dl>

          <h2>Requests per day</h2>
          <p className={styles.note}>
            Model calls the provider counted (429s and paused requests left out). Groq's free plan allows{' '}
            {count(stats.modelRequestsPerDay)} in any 24 hours: the window rolls instead of resetting at midnight, so
            two days under the line can still reach it between them.
          </p>
          <DayBars
            label={`Requests per day over ${stats.days} days, against Groq's limit of ${count(stats.modelRequestsPerDay)} in any 24 hours`}
            days={range}
            values={requests}
            limit={{ value: stats.modelRequestsPerDay, label: `Groq's limit, ${count(stats.modelRequestsPerDay)} in any 24 hours` }}
          />

          <h2>Tokens per day</h2>
          <p className={styles.note}>
            Input and output tokens of every call, against the site's own budget (<code>AGENT_DAILY_TOKEN_BUDGET</code>),
            which resets at 00:00 UTC.
          </p>
          <DayBars
            label={`Tokens per day over ${stats.days} days, against the site's budget of ${count(stats.siteTokensPerDay)}`}
            days={range}
            values={tokens}
            limit={{ value: stats.siteTokensPerDay, label: `Site budget, ${count(stats.siteTokensPerDay)} a day` }}
          />

          <h2>Calls per day by feature</h2>
          {features.length === 0 && <p className={styles.note}>No model calls in these days.</p>}
          {features.map(({ feature }) => {
            const perDay = new Map(stats.perDay.filter((d) => d.feature === feature).map((d) => [d.day, d.calls]))
            return (
              <div key={feature} className={styles.multiple}>
                <h3>{featureLabel(feature)}</h3>
                <DayBars label={`${featureLabel(feature)}: calls per day`} days={range} values={perDay} max={callsMax} />
              </div>
            )
          })}

          {features.length > 0 && (
            <>
              <h2>Errors, rate limits and latency</h2>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope='col'>Feature</th>
                    <th scope='col'>Calls</th>
                    <th scope='col'>Errors</th>
                    <th scope='col'>Rate-limited</th>
                    <th scope='col'>p50</th>
                    <th scope='col'>p95</th>
                  </tr>
                </thead>
                <tbody>
                  {features.map((f) => (
                    <tr key={f.feature}>
                      <th scope='row'>{featureLabel(f.feature)}</th>
                      <td>{count(f.calls)}</td>
                      <td>{percent(f.errorShare)}</td>
                      <td>{percent(f.rateLimitShare)}</td>
                      <td>{seconds(f.p50Ms)}</td>
                      <td>{seconds(f.p95Ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={styles.note}>Latency is of the calls that answered, waits for per-minute limits included.</p>
            </>
          )}

          <h2>Lines removed per document</h2>
          <p className={styles.note}>
            Tailored and strengthened documents: lines the code checks and the verifier model removed, on
            average per document, by prompt version.
          </p>
          {stats.removals.length === 0 && <p className={styles.note}>No documents in these days.</p>}
          {documentKinds.map(({ feature, version }) => {
            const perDocument = new Map(stats.removals
              .filter((r) => r.feature === feature && r.promptVersion === version)
              .map((r) => [r.day, r.verifierRemoved / r.documents]))
            const label = `${featureLabel(feature)}, prompt v${version}: lines the verifier removed per document`
            return (
              <div key={`${feature} ${version}`} className={styles.multiple}>
                <h3>{featureLabel(feature)}, prompt v{version}: by the verifier</h3>
                <DayBars label={label} days={range} values={perDocument} max={removalsMax} format={(value) => value.toFixed(1)} />
              </div>
            )
          })}
          {stats.removals.length > 0 && (
            <details className={styles.details}>
              <summary>Every day, by the code and by the verifier</summary>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope='col'>Day</th>
                    <th scope='col'>Feature</th>
                    <th scope='col'>Prompt</th>
                    <th scope='col'>Documents</th>
                    <th scope='col'>By the code</th>
                    <th scope='col'>By the verifier</th>
                  </tr>
                </thead>
                <tbody>
                  {[...stats.removals].reverse().map((r) => (
                    <tr key={`${r.day} ${r.feature} ${r.promptVersion}`}>
                      <th scope='row'>{r.day}</th>
                      <td>{featureLabel(r.feature)}</td>
                      <td>v{r.promptVersion}</td>
                      <td>{count(r.documents)}</td>
                      <td>{(r.claimsRemoved / r.documents).toFixed(1)}</td>
                      <td>{(r.verifierRemoved / r.documents).toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}

          <Feedback feedback={stats.feedback} range={range} />
        </>
      )}
    </section>
  )
}
