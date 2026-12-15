// `pnpm --filter @codehired/api disposable:update`: refreshes the list of throwaway email domains
// that sign-up rejects (#182) from https://github.com/disposable-email-domains/disposable-email-domains
// (CC0, public domain). The list lives in the repository, so sign-up never calls an outside
// service. The "Refresh disposable domains" workflow runs this every week and commits the result.
import { readFile, writeFile } from 'node:fs/promises'

const SOURCE = 'https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf'
const OUTPUT = new URL('../src/utils/disposable-domains.json', import.meta.url)

// Mail providers real people use: a mistake upstream must never stop them signing up
const NEVER_BLOCK = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com',
  'gmx.net', 'zoho.com', 'yandex.com', 'mail.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'tuta.io'
])
// More removed than this at once means the source changed, not that many services closed
const MAX_REMOVED_SHARE = 0.1

const response = await fetch(SOURCE, { signal: AbortSignal.timeout(30_000) })
if (!response.ok) throw new Error(`The list's source answered ${response.status}`)

// One domain per line; `#` starts a comment
const domains = [...new Set((await response.text())
  .split('\n')
  .map((line) => line.replace(/#.*/, '').trim().toLowerCase())
  .filter((line) => /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(line)))]
  .sort()

// A sudden drop means the source changed format: keep the old list rather than lose the check
if (domains.length < 1000) throw new Error(`Only ${domains.length} domains in the list: not writing it`)

const kept = domains.filter((domain) => !NEVER_BLOCK.has(domain))
if (kept.length < domains.length) {
  console.warn(`Left out ${domains.filter((domain) => NEVER_BLOCK.has(domain)).join(', ')}: real mail providers`)
}

const current = new Set(JSON.parse(await readFile(OUTPUT, 'utf8')))
const keptSet = new Set(kept)
const removed = [...current].filter((domain) => !keptSet.has(domain)).length
if (removed > current.size * MAX_REMOVED_SHARE) {
  throw new Error(`The new list drops ${removed} of ${current.size} domains: not writing it. Check the source by hand`)
}

await writeFile(OUTPUT, `${JSON.stringify(kept, null, 0).replaceAll('","', '",\n"').replace('[', '[\n').replace(/]$/, '\n]')}\n`)
console.log(`Wrote ${kept.length} domains to src/utils/disposable-domains.json`)
