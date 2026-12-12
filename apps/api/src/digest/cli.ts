// `pnpm digest`: the daily digest emails (#134). Runs after the scheduled ingestion and the job
// alerts, in two steps with the agent's `uv run digest-read` in between (digest/job.ts):
// `pnpm digest --prepare`, then `pnpm digest --send`. Without a step flag it does both, which is
// what a run without the agent needs.
import { appendFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { chooseMailer, type Mailer } from '../alerts/mailer.js'
import { CONFIG } from '../config.js'
import { db } from '../db/database.js'
import { runMigrations } from '../db/migrations.js'
import { createCallBudget } from '../ingest/budget.js'
import { prepareDigests, sendDigests } from './job.js'

const USAGE = `Usage: pnpm digest [--prepare | --send] [--dry-run]

  --prepare  Only shortlist today's digests, for the agent to read
  --send     Only send today's shortlisted digests
  --dry-run  Show who is due and how many jobs each would get; change and send nothing
  --help     Show this message`

let steps: { prepare: boolean, send: boolean }
let dryRun: boolean
try {
  const argv = process.argv.slice(2)
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      prepare: { type: 'boolean', default: false },
      send: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  })
  if (values.help) {
    console.log(USAGE)
    process.exit(0)
  }
  const both = !values.prepare && !values.send
  steps = { prepare: both || values.prepare, send: both || values.send }
  dryRun = values['dry-run']
} catch (error) {
  console.error(`${(error as Error).message}\n\n${USAGE}`)
  process.exit(2)
}

// The same sender, settings and quota as the job alerts. Without them nothing is prepared either:
// rows nobody can send would only expire
const { SITE_URL, DAILY_LIMIT, MONTHLY_LIMIT } = CONFIG.ALERTS
const choice = chooseMailer(CONFIG.ALERTS)
const missing = [...(choice.provider ? [] : choice.missing), ...(SITE_URL ? [] : ['SITE_URL'])]
if (missing.length > 0 && !dryRun) {
  console.log(`Job digests skipped: set ${missing.join(', ')} to send them`)
  process.exit(0)
}

const applied = await runMigrations()
if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}`)

const lines: string[] = []
let failed = 0

if (steps.prepare) {
  const summary = await prepareDigests({ dryRun, log: console.log })
  lines.push(`${dryRun ? 'Dry run, nothing saved. ' : ''}Digests due: ${summary.due}, shortlisted: ${summary.pending}, nothing new: ${summary.empty}`)
}

if (steps.send && !dryRun && choice.provider) {
  const mailer: Mailer = choice.mailer
  console.log(`Sending through ${choice.provider === 'gmail' ? 'Gmail' : 'Resend'}`)
  const summary = await sendDigests({
    mailer,
    siteUrl: SITE_URL!,
    // The alerts' counter: digests and alerts share the provider's free quota
    budget: createCallBudget(choice.provider, { day: DAILY_LIMIT, month: MONTHLY_LIMIT }),
    log: console.log
  })
  failed = summary.failed
  lines.push(`Digests sent: ${summary.sent}, nothing worth sending: ${summary.empty}, failed: ${summary.failed}, ` +
    `left for the next run: ${summary.deferred}, expired: ${summary.expired}`)
}

for (const line of lines) console.log(line)
if (process.env.GITHUB_STEP_SUMMARY && lines.length > 0) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Job digests\n\n${lines.join('\n\n')}\n`)
}

db.close()

// A provider error fails the run, so GitHub emails the owner; the digest is retried next time
if (failed > 0) process.exitCode = 1
