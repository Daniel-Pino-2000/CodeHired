// `pnpm verification-emails`: emails a verification link to each account made before email
// verification existed (#182), so nobody's alerts or AI features pause without warning. A batch
// per run, within the email budget the alerts and digests share (Gmail allows about 500 a day):
// the scheduled ingestion runs it every 6 hours until everyone has one.
import { appendFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { chooseMailer } from '../alerts/mailer.js'
import { CONFIG } from '../config.js'
import { db } from '../db/database.js'
import { runMigrations } from '../db/migrations.js'
import { createCallBudget } from '../ingest/budget.js'
import { sendLaunchEmails } from './launch.js'

const DEFAULT_BATCH = 50

const USAGE = `Usage: pnpm verification-emails [--limit=N] [--dry-run]

  --limit    Emails to send at most this run (default ${DEFAULT_BATCH}), within the daily email budget
  --dry-run  Count who would get one, and send nothing
  --help     Show this message`

let limit: number
let dryRun: boolean
try {
  const argv = process.argv.slice(2)
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      limit: { type: 'string', default: String(DEFAULT_BATCH) },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  })
  if (values.help) {
    console.log(USAGE)
    process.exit(0)
  }
  limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit must be a whole number')
  dryRun = values['dry-run']
} catch (error) {
  console.error(`${(error as Error).message}\n\n${USAGE}`)
  process.exit(2)
}

const { SITE_URL, DAILY_LIMIT, MONTHLY_LIMIT } = CONFIG.ALERTS
const choice = chooseMailer(CONFIG.ALERTS)
const missing = [...(choice.provider ? [] : choice.missing), ...(SITE_URL ? [] : ['SITE_URL'])]
if (missing.length > 0 && !dryRun) {
  console.log(`Verification emails skipped: set ${missing.join(', ')} to send them`)
  process.exit(0)
}

const applied = await runMigrations()
if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}`)

const provider = choice.provider ?? 'resend'
const summary = await sendLaunchEmails({
  mail: {
    mailer: dryRun || !choice.provider ? { send: async () => {} } : choice.mailer,
    siteUrl: SITE_URL ?? 'http://localhost:5173',
    // Counted with the alerts and digests, under the same caps
    budget: createCallBudget(provider, { day: DAILY_LIMIT, month: MONTHLY_LIMIT })
  },
  limit,
  dryRun
})

const line = `${dryRun ? 'Dry run, nothing sent. ' : ''}Verification emails sent: ${summary.sent}, failed: ${summary.failed}, ` +
  `left for the next runs: ${summary.left}`
console.log(line)

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Verification emails\n\n${line}\n`)
}

db.close()

// A provider error fails the run, so GitHub emails the owner; the rest go out next time
if (summary.failed > 0) process.exitCode = 1
