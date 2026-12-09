// `pnpm alerts`: email every job alert that is due (#22). Runs after the scheduled ingestion.
import { appendFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { CONFIG } from '../config.js'
import { db } from '../db/database.js'
import { runMigrations } from '../db/migrations.js'
import { createCallBudget } from '../ingest/budget.js'
import { runAlertDigest } from './digest.js'
import { chooseMailer, type Mailer } from './mailer.js'

const USAGE = `Usage: pnpm alerts [--dry-run]

  --dry-run  Find the new jobs for every due alert, but send nothing and change nothing
  --help     Show this message`

let dryRun: boolean
try {
  const argv = process.argv.slice(2)
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  })
  if (values.help) {
    console.log(USAGE)
    process.exit(0)
  }
  dryRun = values['dry-run']
} catch (error) {
  console.error(`${(error as Error).message}\n\n${USAGE}`)
  process.exit(2)
}

const { SITE_URL, DAILY_LIMIT, MONTHLY_LIMIT } = CONFIG.ALERTS
const choice = chooseMailer(CONFIG.ALERTS)
const missing = [...(choice.provider ? [] : choice.missing), ...(SITE_URL ? [] : ['SITE_URL'])]
// A dry run sends nothing, so it needs only the site's address (and falls back to localhost)
if (missing.length > 0 && !dryRun) {
  console.log(`Job alerts skipped: set ${missing.join(', ')} to send them`)
  process.exit(0)
}

const applied = await runMigrations()
if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}`)

const mailer: Mailer = dryRun || !choice.provider ? { send: async () => {} } : choice.mailer
const provider = choice.provider ?? 'resend'
if (!dryRun) console.log(`Sending through ${provider === 'gmail' ? 'Gmail' : 'Resend'}`)

const summary = await runAlertDigest({
  mailer,
  siteUrl: SITE_URL ?? 'http://localhost:5173',
  // Each provider's sends are counted on their own in `api_usage`, under the same caps
  budget: createCallBudget(provider, { day: DAILY_LIMIT, month: MONTHLY_LIMIT }),
  dryRun,
  log: console.log
})

const line = `${dryRun ? 'Dry run, nothing sent. ' : ''}Alerts due: ${summary.due}, sent: ${summary.sent}, ` +
  `no new jobs: ${summary.empty}, failed: ${summary.failed}, left for the next run: ${summary.deferred}`
console.log(line)

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Job alerts\n\n${line}\n`)
}

db.close()

// A provider error fails the run, so GitHub emails the owner; the alerts are retried next time
if (summary.failed > 0) process.exitCode = 1
