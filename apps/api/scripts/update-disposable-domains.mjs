// `pnpm --filter @codehired/api disposable:update`: refreshes the list of throwaway email domains
// that sign-up rejects (#182) from https://github.com/disposable-email-domains/disposable-email-domains
// (CC0, public domain). The list lives in the repository, so sign-up never calls an outside
// service; run this now and then and commit the result.
import { writeFile } from 'node:fs/promises'

const SOURCE = 'https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf'
const OUTPUT = new URL('../src/utils/disposable-domains.json', import.meta.url)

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

await writeFile(OUTPUT, `${JSON.stringify(domains, null, 0).replaceAll('","', '",\n"').replace('[', '[\n').replace(/]$/, '\n]')}\n`)
console.log(`Wrote ${domains.length} domains to src/utils/disposable-domains.json`)
