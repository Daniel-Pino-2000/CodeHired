// Work authorization in the fit check (#358): a port of apps/agent/codehired_agent/
// work_authorization.py, line by line, so the daily digest judges citizenship and sponsorship as the
// fit check does. The rules are explained there. Both are tested against
// packages/shared/work-authorization-vectors.json: change the rules in both and add a case there.
//
// The user's answer is optional and sensitive: it is compared here and never logged or guessed.
import { WORK_AUTHORIZATIONS } from '../types.js'
import type { WorkAuthorization } from '../types.js'
import type { CandidateFit } from './degrees.js'

// As the fit check shows them: "Your profile: US citizen"
export const WORK_AUTHORIZATION_LABELS: Record<WorkAuthorization, string> = {
  us_citizen: 'US citizen',
  permanent_resident: 'permanent resident (Green Card)',
  other_authorization: 'authorized to work, no sponsorship needed',
  needs_sponsorship: 'you need visa sponsorship'
}

// How each answer compares, in WORK_AUTHORIZATIONS' order
type Reading = readonly CandidateFit[]

const CITIZENS: Reading = ['meets', 'gap', 'gap', 'gap']
const RESIDENTS: Reading = ['meets', 'meets', 'gap', 'gap']
// US persons include refugees and people granted asylum
const PERSONS: Reading = ['meets', 'meets', 'unknown', 'gap']
// Someone on a visa is authorized today, and needs a sponsor to stay so
const AUTHORIZED: Reading = ['meets', 'meets', 'meets', 'unknown']
const NO_SPONSOR: Reading = ['meets', 'meets', 'meets', 'gap']
const SPONSORS: Reading = ['meets', 'meets', 'meets', 'meets']
const UNCLEAR_SPONSOR: Reading = ['meets', 'meets', 'meets', 'unknown']

const COUNTRY = /\bU\.\s?S\b\.?(?:A\b\.?)?|\bUSA\b|\b(?:the\s+)?United\s+States(?:\s+of\s+America)?\b/gi
const H1B = /\bH-?\s?1-?\s?B\b/gi
const SENTENCE = /(?<=[.;!?])\s+|\n+/

const CITIZEN = /\b(?:US|American)[\s-]+citizen(?:s|ship)?\b|\bcitizen(?:s|ship)?\s+(?:of|in)\s+(?:the\s+)?US\b/i
const RESIDENT = /\bgreen[\s-]?card|\bpermanent\s+residen(?:t|ts|ce|cy)\b/i
// Staffing agencies' short forms, in capitals: "USC/GC only"
const USC = /\bUSC\b/
const GC = /\bGC\b(?![\s-]*EAD)|\bLPRs?\b/
const PERSON = /\bUS\s+persons?\b/i
const TO_WORK = String.raw`\b(?:authori[sz]ed|authori[sz]ation|eligible|eligibility|right)\s+to\s+(?:legally\s+|lawfully\s+)?work\b`
const AUTHORIZED_WORDS = new RegExp(
  String.raw`${TO_WORK}\s+(?:[\w-]+\s+){0,5}?(?:in|within)\s+(?:the\s+)?US\b(?!\s+time)` +
    // With no country: every posting CodeHired lists is open to people in the US
    String.raw`|${TO_WORK}(?!\s+(?:[\w-]+\s+){0,5}(?:in|within|from|on|as)\b|\s+(?:states?|checks?)\b)` +
    String.raw`|\bUS\s+work\s+authori[sz]ation\b|\bwork\s+authori[sz]ation\s+(?:in|for)\s+(?:the\s+)?US\b`,
  'i'
)

// "US citizens and those authorized to work in the US": what makes it a list of who may apply
const AND_OTHERS = /\bor\b|\/|\b(?:those|all|any|anyone|everyone|others?|people|individuals|persons)\b/i

const SPONSOR = /\bsponsor(?:s|ed|ing|ships?)?\b|\bH1B\b/i
const NOT = String.raw`\b(?:no|not|cannot|can't|won't|unable|without|never|don't|doesn't|isn't|aren't|nor|neither)\b`
const NO_SPONSORSHIP = new RegExp(
  String.raw`${NOT}[^;]{0,80}?\b(?:sponsor|H1B\b)` +
    String.raw`|\b(?:sponsor(?:s|ed|ing|ships?)?|H1B)\b[^,;]{0,60}?\b(?:not|cannot|can't|won't|isn't|unavailable)\b` +
    String.raw`|\bsponsorship\s*[:-]\s*(?:no|none)\b`,
  'i'
)
const OFFERS_SPONSORSHIP = /\bsponsorship\s+(?:is\s+)?(?:available|offered|provided)\b|\b(?:we|will|can|do)\s+(?:offer|provide|sponsor)\b/i
const VISA = /\bvisas?\b|\bimmigration\b|\bemployment\b|\bwork\b|\bH1B\b/i
const CLEARANCE = /\bclearances?\b|\bpolygraph\b|\bpublic\s+trust\b|\bTS\/SCI\b/i

// Sentences that name a status and ask for none, or ask for another country's
const SKIPPED = new RegExp(
  String.raw`\bnot\s+(?:be\s+)?(?:an?\s+)?(?:required|necessary|needed|mandatory)\b|\bregardless\b` +
    String.raw`|\bdiscriminat|\bwithout\s+regard\b|\bequal\s+(?:employment\s+)?opportunity\b` +
    String.raw`|\bnon-?\s?(?:US|citizens?)\b` +
    String.raw`|\bcanad(?:a|ian)|\bmexic(?:o|an)|\bUK\b|\bunited\s+kingdom\b|\bbritish\b|\beurope(?:an)?\b` +
    String.raw`|\bEU\b|\bireland\b|\bgermany\b|\bfrance\b|\bspain\b|\bpoland\b|\bindia(?:n)?\b` +
    String.raw`|\baustralia(?:n)?\b|\bsingapore\b|\bbrazil(?:ian)?\b|\bisrael(?:i)?\b|\bjapan\b` +
    String.raw`|\bcountr(?:y|ies)\b`,
  'i'
)
// A way in for someone the rest of the sentence leaves out: no gap
const SOFT = new RegExp(
  String.raw`\bprefer|\bideally\b|\ba\s+plus\b|\blicen[sc]es?\b|\basyl|\brefugees?\b|\bprotected\b` +
    String.raw`|\bequivalent\b|\bexcept|\bexempt|\bwaivers?\b|\bother\s+(?:valid\s+)?(?:work|visas?|status)\b` +
    String.raw`|\blived\b|\bresid(?:e|ed|ing)\b`,
  'i'
)
const OTHER_PERMITS = /\bEADs?\b|\bOPT\b|\bCPT\b|\bTN\s+[Vv]isa/
// More than the status itself: "sole US citizenship", "US citizen who lived here for five years"
const MORE_THAN_STATUS = /\bdual\b|\bsole(?:ly)?\b|\bborn\b|\blived\b|\bresid(?:e|ed|ing)\b/i

// Worst first
const FITS: readonly CandidateFit[] = ['gap', 'unknown', 'meets']

type Join = (one: CandidateFit, other: CandidateFit) => CandidateFit
const each = (join: Join, one: Reading | null, other: Reading): Reading => one ? one.map((fit, index) => join(fit, other[index])) : other
const worst: Join = (one, other) => FITS.find((fit) => fit === one || fit === other)!
const agreed: Join = (one, other) => one === other ? one : 'unknown'
// The reading with 'unknown' for every `fit`
const unsure = (reading: Reading, fit: CandidateFit): Reading => reading.map((one) => one === fit ? 'unknown' : one)

// What a text says: the statuses it takes, whoever may work here, and sponsorship
interface Said {
  // "US citizens or green card holders"
  named: Reading | null
  // "Authorized to work in the US"
  work: Reading | null
  sponsor: Reading | null
}

const together = ({ named, work, sponsor }: Said) =>
  [named, work, sponsor].reduce<Reading | null>((found, reading) => reading ? each(worst, found, reading) : found, null)

function read (raw: string): Said {
  const text = raw.replaceAll('’', "'").replace(COUNTRY, 'US').replace(H1B, 'H1B')
  const said: Said = { named: null, work: null, sponsor: null }
  for (const sentence of text.split(SENTENCE)) {
    if (SKIPPED.test(sentence)) continue
    const soft = SOFT.test(sentence) || OTHER_PERMITS.test(sentence)
    const more = MORE_THAN_STATUS.test(sentence)
    const asWorded = (reading: Reading) => {
      const softened = soft ? unsure(reading, 'gap') : reading
      return more ? unsure(softened, 'meets') : softened
    }

    const status = statusIn(sentence)
    const authorized = sentence.search(AUTHORIZED_WORDS)
    if (authorized !== -1) {
      // "Must be a US citizen and authorized to work in the US" isn't open to all of them
      const narrow = status && !AND_OTHERS.test(between(sentence, authorized))
      said.work = each(worst, said.work, asWorded(narrow ? each(agreed, status, AUTHORIZED) : AUTHORIZED))
    } else if (status) {
      // "Must be a US citizen. Green card holders welcome": the two don't agree
      said.named = each(agreed, said.named, asWorded(status))
    }
    const sponsor = sponsorship(sentence)
    if (sponsor) said.sponsor = each(worst, said.sponsor, asWorded(sponsor))
  }
  return said
}

function statusIn (sentence: string): Reading | null {
  if (RESIDENT.test(sentence) || GC.test(sentence)) return RESIDENTS
  if (PERSON.test(sentence)) return PERSONS
  return CITIZEN.test(sentence) || USC.test(sentence) ? CITIZENS : null
}

// The words from the last status named before `end`, up to it; none when it comes later
function between (sentence: string, end: number): string {
  const before = sentence.slice(0, end)
  const ends = [RESIDENT, GC, PERSON, CITIZEN, USC].flatMap((pattern) =>
    [...before.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].map((match) => match.index + match[0].length))
  return ends.length > 0 ? before.slice(Math.max(...ends)) : ''
}

function sponsorship (sentence: string): Reading | null {
  if (!SPONSOR.test(sentence)) return null
  // "Unable to sponsor a clearance"
  if (CLEARANCE.test(sentence) && !VISA.test(sentence)) return null
  const refuses = NO_SPONSORSHIP.test(sentence)
  if (refuses === OFFERS_SPONSORSHIP.test(sentence)) return UNCLEAR_SPONSOR
  return refuses ? NO_SPONSOR : SPONSORS
}

const unlessAccepted: Join = (quoted, summedUp) => quoted === 'gap' && summedUp === 'meets' ? 'unknown' : quoted
const unlessRefused: Join = (quoted, summedUp) => quoted === 'meets' && summedUp === 'gap' ? 'unknown' : quoted

// How each answer compares with a work authorization requirement; null when the wording has nothing
// these rules can compare, so the user's answer wouldn't help. The posting's own words decide, and
// the model's summary of them only where they are silent or cut short.
export function readWorkAuthorization (requirement: string, quote: string): Record<WorkAuthorization, CandidateFit> | null {
  const quoted = read(quote)
  const summary = read(requirement)
  let reading = together(quoted)
  const summedUp = together(summary)
  if (!reading) {
    reading = summedUp
  } else if (summedUp) {
    // "US citizen or Green Card", quoting only "US citizens": no gap
    if (summary.named) reading = each(unlessAccepted, reading, summary.named)
    // "US citizens only", quoting only "no sponsorship": the rest isn't quoted
    if (!quoted.named && !quoted.work) reading = each(unlessRefused, reading, summedUp)
  }
  if (!reading) return null
  if (CLEARANCE.test(requirement)) reading = unsure(reading, 'meets')
  if (reading.every((fit) => fit === 'unknown')) return null
  const fits = reading
  return Object.fromEntries(WORK_AUTHORIZATIONS.map((answer, index) => [answer, fits[index]])) as Record<WorkAuthorization, CandidateFit>
}

// The user's answer against one requirement, and whether an answer would help
export function judgeWorkAuthorization (requirement: string, quote: string, answer: WorkAuthorization | null): { fit: CandidateFit, answerable: boolean } {
  const reading = readWorkAuthorization(requirement, quote)
  return { fit: reading && answer ? reading[answer] : 'unknown', answerable: reading !== null }
}
