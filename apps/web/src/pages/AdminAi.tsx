import { useEffect, useState } from 'react'
import type { ModelCallStats } from '@codehired/shared/api'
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

const percent = (share: number) => `${Math.round(share * 1000) / 10}%`
const seconds = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`)
const count = (value: number) => value.toLocaleString('en-US')

interface DayBarsProps {
  label: string
  days: string[]
  values: Map<string, number>
  // A reference line (the model's daily limit), drawn when given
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
          </dl>

          <h2>Tokens per day</h2>
          <p className={styles.note}>Input and output tokens of every call, against the model's daily limit.</p>
          <DayBars
            label={`Tokens per day over ${stats.days} days, against a limit of ${count(stats.modelTokensPerDay)}`}
            days={range}
            values={tokens}
            limit={{ value: stats.modelTokensPerDay, label: `Model limit, ${count(stats.modelTokensPerDay)} a day` }}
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
        </>
      )}
    </section>
  )
}
