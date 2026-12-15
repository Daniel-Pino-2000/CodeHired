// `pnpm skills:other`: the skills people add that the technology dictionary doesn't have (#181),
// most common first, so the owner can promote them into packages/shared/technologies.json (see
// "Adding a technology" in CONTRIBUTING.md). Counts only: it never reads who listed what.
import { parseArgs } from 'node:util'
import { db } from './database.js'
import { ProfileModel } from '../models/profile.js'

const USAGE = `Usage: pnpm skills:other [--min=<n>] [--limit=<n>]

  --min    Profiles a skill needs to be listed (default 2, so no one-off entry shows)
  --limit  How many skills to list (default 50)
  --help   Show this message`

function count (value: string, name: string, least: number) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < least) {
    console.error(`--${name} must be a whole number of at least ${least}\n\n${USAGE}`)
    process.exit(2)
  }
  return number
}

let minProfiles: number
let limit: number
try {
  const argv = process.argv.slice(2)
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      min: { type: 'string', default: '2' },
      limit: { type: 'string', default: '50' },
      help: { type: 'boolean', short: 'h', default: false }
    }
  })
  if (values.help) {
    console.log(USAGE)
    process.exit(0)
  }
  minProfiles = count(values.min, 'min', 1)
  limit = count(values.limit, 'limit', 1)
} catch (error) {
  console.error(`${(error as Error).message}\n\n${USAGE}`)
  process.exit(2)
}

const skills = await ProfileModel.otherSkillCounts({ minProfiles, limit })

if (skills.length === 0) {
  console.log(`No other skill is listed by ${minProfiles} or more profiles yet.`)
} else {
  const width = String(skills[0]!.profiles).length
  for (const { name, profiles } of skills) console.log(`${String(profiles).padStart(width)}  ${name}`)
}
db.close()
