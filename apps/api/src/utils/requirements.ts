// A posting's stored requirements against one profile, in code: the second step of the agent's fit
// check (`judge`, `decide` and `score_verdict` in apps/agent/codehired_agent/fitcheck.py), ported
// line by line so the daily digest (#134) can check many users against one reading of a job with
// no model call and no request to the agent.
//
// The agent reads each posting once and stores what it found in `agent_job_requirements` (#151).
// Both ports are tested against the same cases, packages/shared/fit-check-vectors.json: change the
// rule in both places and add a case there, or CI fails.
import { z } from 'zod'
import { US_STATES } from '../ingest/filters.js'
import { tagTechnologies, technologyMentions, technologySpans } from '../ingest/technologies.js'
import type { FitVerdict, Level } from '../types.js'
import type { FitCandidate } from './fit.js'

export const VERDICT_LABELS: Record<FitVerdict, string> = {
  strong: 'Strong fit',
  possible: 'Possible fit',
  stretch: 'Stretch',
  not_a_fit: 'Not a fit'
}
// In place of "Possible fit" when the posting lists no technologies to score (#319)
const NO_SCORE_LABEL = 'Too little to score'
// Worst first: a lower index is a worse fit
const VERDICT_ORDER: readonly FitVerdict[] = ['not_a_fit', 'stretch', 'possible', 'strong']
const rank = (verdict: FitVerdict) => VERDICT_ORDER.indexOf(verdict)

// A required finding in one of these can rule the candidate out on its own
export const DEAL_BREAKERS: ReadonlySet<string> = new Set(['work_authorization', 'clearance', 'location', 'office_days', 'experience'])

// The most years of experience each level usually means; staff and lead have no ceiling
const LEVEL_MAX_YEARS: Record<Level, number | null> = { intern: 2, junior: 2, mid: 5, senior: 8, staff: null, lead: null }
// Office days (#241): an onsite candidate takes any schedule, a hybrid one only a part-week one.
// Full time in the office: five days, every day, Monday to Friday, "fully on-site", "100% in office"
const AT_OFFICE = String.raw`(?:on-?\s?site|in[- ](?:the\s+)?office|in[- ]person|at\s+(?:the|our)\s+office)`
const FULL_TIME_OFFICE = new RegExp(
  String.raw`\b(?:5|five)\s+days\b|\bevery\s*day\b|\bdaily\b|\bmonday\s*(?:through|to|-|–)\s*friday\b` +
    String.raw`|\b(?:fully|full[- ]time|100\s?%)\s+${AT_OFFICE}|${AT_OFFICE}\s+(?:full[- ]time|100\s?%)`,
  'i'
)
// A part-week schedule: "hybrid", "three days a week", "2-3 days", "4 days in the office"
const FEW = '(?:[1-4]|one|two|three|four)'
const HYBRID_SCHEDULE = new RegExp(String.raw`\bhybrid\b|\b${FEW}(?:\s*(?:-|–|to|or)\s*${FEW})?\s+days?\b`, 'i')
// "Python or Go", "React/Vue": having one of the skills a finding names is enough
const OR_WORD = /\bor\b/i

// Whether the text offers a choice: "or", or a slash between two named technologies ("React/Vue").
// A slash inside a term is no choice: CI/CD, TCP/IP, PL/SQL, A/B, I/O (#242)
function hasAlternatives (text: string): boolean {
  if (OR_WORD.test(text)) return true
  const spans = technologySpans(text)
  const ends = new Set(spans.map(([, end]) => end))
  const starts = new Set(spans.map(([start]) => start))
  for (const slash of text.matchAll(/\//g)) {
    let before = slash.index
    while (before > 0 && text[before - 1] === ' ') before--
    let after = slash.index + 1
    while (after < text.length && text[after] === ' ') after++
    if (ends.has(before) && starts.has(after)) return true
  }
  return false
}

// What stands between two technologies of one choice: "or" ("Python or Go", "Python (or Go)",
// "Python and/or Go", "Python or a language like Go") or a slash. "and" or a new clause ends it
const CHOICE = /^(?:\s+[\w+-]+){0,2}\s*[(,]?\s*or\b(?:\s+[^\s,;:.()]+){0,5}\s*$|^\s*\/\s*$/i
const AND_OR = /\band\s*\/\s*or\b/gi
const AND = /\band\b/i
// A comma, or examples ("SQL databases such as PostgreSQL or MySQL"), carries a choice on
const CARRIES_ON = /^\s*,\s*$|^(?:\s+[\w-]+){0,2}\s*[(,]?\s*(?:such as|like|e\.g\.),?\s*$/i

// The groups of technologies a text offers a choice from: "Python, Go or Rust, and AWS" has one, of
// the first three (#301)
function choices (text: string): Array<Set<string>> {
  const groups: Array<Set<string>> = []
  let group = new Set<string>()
  let isChoice = false
  let lastEnd = 0
  for (const { start, end, slug } of technologyMentions(text)) {
    const between = text.slice(lastEnd, start).replace(AND_OR, 'or')
    const chooses = CHOICE.test(between) && !AND.test(between)
    if (group.size === 0 || !(chooses || CARRIES_ON.test(between))) {
      if (isChoice) groups.push(group)
      group = new Set()
      isChoice = false
    } else if (chooses) {
      isChoice = true
    }
    group.add(slug)
    lastEnd = end
  }
  if (isChoice) groups.push(group)
  return groups
}

// A US state in free text (#171): a full name in any case ("Texas", "new york"), or a code in
// capitals after a comma ("Grapevine, TX"), never alone, since "IN", "OR" and "ME" are words. A
// country code after a city ("Berlin, DE") reads as a state: at worst that leaves a finding
// 'unknown', or calls a gap someone who doesn't live there either
const STATE_BY_NAME = new Map(Object.entries(US_STATES).map(([code, name]) => [name.toLowerCase(), code]))
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const STATE_NAME = new RegExp(
  '\\b(?:(washington,?\\s*d\\.?\\s*c)\\b\\.?|(' +
    [...STATE_BY_NAME.keys()].sort((a, b) => b.length - a.length).map((name) => escapeRegExp(name).replace(/ /g, '\\s+')).join('|') +
    '))\\b',
  'gi'
)
const STATE_CODE = /,\s*([A-Z]{2})\b/g
// A location requirement that only says where remote workers may live is left to office days
const REMOTE = /\bremote\b/i
const ON_SITE = /\bon-?\s?site\b|\bin[- ]office\b|\boffice\b|\bhybrid\b/i

// The fit score's lower bound for each verdict; below the last one, not a fit
const SCORE_BANDS: ReadonlyArray<[number, FitVerdict]> = [[75, 'strong'], [55, 'possible'], [35, 'stretch']]
// With no score (nothing to compare), the verdict starts here
const NO_SCORE_VERDICT: FitVerdict = 'possible'
// The best verdict with no score for a level two or more steps from every wanted one. A score is
// already capped for it (fit.ts's LEVEL_MISMATCH_CAP)
const LEVEL_MISMATCH_VERDICT_CAP: FitVerdict = 'stretch'
// The best verdict for an on-site job when the candidate wants remote, or the reverse
const WORKPLACE_MISMATCH_CAP: FitVerdict = 'stretch'

export type CandidateFit = 'meets' | 'gap' | 'unknown'

// One requirement as the agent stores it (its `Requirement` model)
export const requirementSchema = z.object({
  category: z.string(),
  requirement: z.string(),
  quote: z.string(),
  required: z.boolean(),
  years: z.number().int().nullable().optional()
})
export type Requirement = z.infer<typeof requirementSchema>

// The part of the agent's stored `JobRequirements` JSON the comparison reads
export const jobRequirementsSchema = z.object({
  job_id: z.string(),
  requirements: z.array(requirementSchema)
})
export type JobRequirements = z.infer<typeof jobRequirementsSchema>

export interface Finding extends Requirement {
  candidate: CandidateFit
  // Required, and of a kind that can rule the candidate out on its own
  dealBreaker: boolean
}

// How the candidate compares with one requirement, from their skills, levels, workplaces, years
// and location: 'unknown' wherever those can't tell
export function judge (requirement: Requirement, candidate: FitCandidate): CandidateFit {
  const { category } = requirement
  if (category === 'office_days') return judgeOfficeDays(requirement, candidate)
  if (category === 'experience') {
    // A degree, or nothing to compare with
    if (requirement.years != null && candidate.yearsOfExperience != null) {
      return candidate.yearsOfExperience >= requirement.years ? 'meets' : 'gap'
    }
    if (requirement.years == null || candidate.levels.length === 0) return 'unknown'
    const ceilings = candidate.levels.map((level) => LEVEL_MAX_YEARS[level])
    if (ceilings.some((ceiling) => ceiling === null)) return 'meets'
    return requirement.years <= Math.max(...(ceilings as number[])) ? 'meets' : 'gap'
  }
  if (category === 'required_skill' || category === 'nice_to_have_skill') {
    return judgeSkill(requirement, candidate)
  }
  if (category === 'location') return judgeLocation(requirement, candidate)
  // Citizenship, clearance, salary, anything else: the profile can't know
  return 'unknown'
}

// By the technologies the requirement itself names, and by its quote's only when it names none: a
// model may list "AWS" and "Terraform" one by one, each with the whole line as its quote, and the
// user who has AWS meets the first (#301). The quote still says when there is a choice
function judgeSkill ({ requirement, quote }: Requirement, candidate: FitCandidate): CandidateFit {
  const text = `${requirement} ${quote}`
  const otherSkills = candidate.otherSkills ?? []
  const has = (slug: string) => candidate.skills.includes(slug)
  const named = tagTechnologies(requirement)
  const quoted = tagTechnologies(quote)
  if (named.length === 0) {
    // "Figma", "Salesforce": met when the user lists it among their other skills (#187).
    // "Strong communication", "distributed systems": the profile can't tell
    if (namesOtherSkill(requirement, otherSkills)) return 'meets'
    if (quoted.length === 0) return namesOtherSkill(text, otherSkills) ? 'meets' : 'unknown'
    return quoted.every(has) || (quoted.some(has) && hasAlternatives(text)) ? 'meets' : 'gap'
  }
  if (named.every(has) || (named.some(has) && hasAlternatives(requirement))) return 'meets'
  // "Python", quoting "Python or Go", is met by Go. A skill the quote doesn't name ("SQL", quoting
  // "PostgreSQL or MySQL") stands for the choice the quote gives
  const offered = choices(quote).filter((group) => [...group].some(has))
  const lacking = named.filter((slug) => !has(slug))
  return lacking.every((slug) => offered.some((group) => group.has(slug) || !quoted.includes(slug))) ? 'meets' : 'gap'
}

// Onsite takes any schedule; hybrid meets a part-week one, not full time in the office, and can't
// tell when the requirement gives no schedule ("on-site in Boston"); remote only is a gap
function judgeOfficeDays (requirement: Requirement, candidate: FitCandidate): CandidateFit {
  if (candidate.workplaces.length === 0) return 'unknown'
  if (candidate.workplaces.includes('onsite')) return 'meets'
  if (!candidate.workplaces.includes('hybrid')) return 'gap'
  const text = `${requirement.requirement} ${requirement.quote}`
  if (FULL_TIME_OFFICE.test(text)) return 'gap'
  return HYBRID_SCHEDULE.test(text) ? 'meets' : 'unknown'
}

// Whether `text` names one of the user's other skills, as a whole word in any case: "Figma" in "3+
// years of Figma", never "Go" in "Google"
export function namesOtherSkill (text: string, otherSkills: readonly string[]): boolean {
  return otherSkills.some((skill) => skill.trim() !== '' && new RegExp(`(?<![a-z0-9])${escapeRegExp(skill.trim())}(?![a-z0-9])`, 'i').test(text))
}

// A gap only when the posting asks to be in one US state and the profile names another. A city is
// never compared, and a remote-only candidate is left to the office-days rule
function judgeLocation (requirement: Requirement, candidate: FitCandidate): CandidateFit {
  if (candidate.workplaces.length === 1 && candidate.workplaces[0] === 'remote') return 'unknown'
  const text = `${requirement.requirement} ${requirement.quote}`
  if (REMOTE.test(text) && !ON_SITE.test(text)) return 'unknown'
  const wanted = usState(text)
  const where = usState(candidate.location ?? '', true)
  if (wanted === null || where === null || wanted === where) return 'unknown'
  return 'gap'
}

// The one US state `text` names, as a two-letter code; null for none or more than one. `alone`: the
// whole text may be a code in any case ("fl"), as a profile's location may be
export function usState (text: string, alone = false): string | null {
  const whole = text.trim().toUpperCase()
  if (alone && Object.hasOwn(US_STATES, whole)) return whole
  const found = new Set<string>()
  for (const match of text.matchAll(STATE_NAME)) {
    found.add(match[1] ? 'DC' : STATE_BY_NAME.get(match[2].toLowerCase().split(/\s+/).join(' '))!)
  }
  for (const match of text.matchAll(STATE_CODE)) {
    if (Object.hasOwn(US_STATES, match[1])) found.add(match[1])
  }
  return found.size === 1 ? [...found][0] : null
}

export function findingsFor (requirements: readonly Requirement[], candidate: FitCandidate): Finding[] {
  return requirements.map((requirement) => ({
    ...requirement,
    candidate: judge(requirement, candidate),
    dealBreaker: requirement.required && DEAL_BREAKERS.has(requirement.category)
  }))
}

export function scoreVerdict (score: number | null): FitVerdict {
  if (score === null) return NO_SCORE_VERDICT
  for (const [bound, verdict] of SCORE_BANDS) {
    if (score >= bound) return verdict
  }
  return 'not_a_fit'
}

// The required findings the profile can't answer: not gaps (#187), but the user must meet them. A
// salary range is nothing to meet.
export const unanswered = (findings: readonly Finding[]) =>
  findings.filter(({ required, candidate, category }) => required && candidate === 'unknown' && category !== 'salary')

const isGood = (verdict: FitVerdict) => verdict === 'strong' || verdict === 'possible'

// The verdict in words: "Strong fit, if you meet these" while a required finding is unanswered, and
// "Too little to score" for a posting that can't be compared (#319)
export function labelFor (verdict: FitVerdict, score: number | null, findings: readonly Finding[]): string {
  if (!isGood(verdict)) return VERDICT_LABELS[verdict]
  if (score === null) return NO_SCORE_LABEL
  return `${VERDICT_LABELS[verdict]}${unanswered(findings).length > 0 ? ', if you meet these' : ''}`
}

// The score's band, capped by a remote job against an on-site wish (or the reverse) and by the
// quoted requirements the candidate fails. `cappedBy` is the finding that set the final verdict.
// A good verdict ends with the required ones the profile can't answer. With the candidate, a location
// or years gap also says what their profile has.
export function decide (score: number | null, findings: readonly Finding[], workplaceMismatch: string | null = null, candidate: FitCandidate | null = null, levelMismatch: string | null = null) {
  let verdict = scoreVerdict(score)
  const reasons = score === null
    ? ['No fit score: the posting names no technologies to compare with your skills.']
    : [`Fit score ${score}/100: ${VERDICT_LABELS[verdict]}.`]
  let cappedBy: Finding | null = null

  // The score gives the workplace a tenth of its weight, but on-site against remote decides alone
  // whether someone can take the job
  if (workplaceMismatch && rank(verdict) > rank(WORKPLACE_MISMATCH_CAP)) {
    verdict = WORKPLACE_MISMATCH_CAP
    reasons.push(`${VERDICT_LABELS[verdict]}: ${workplaceMismatch}`)
  }

  if (levelMismatch && rank(verdict) > rank(LEVEL_MISMATCH_VERDICT_CAP)) {
    verdict = LEVEL_MISMATCH_VERDICT_CAP
    reasons.push(`${VERDICT_LABELS[verdict]}: ${levelMismatch}`)
  }

  for (const finding of findings) {
    if (finding.candidate !== 'gap' || !finding.required) continue
    let cap: FitVerdict | null = null
    if (finding.dealBreaker) cap = 'not_a_fit'
    else if (finding.category === 'required_skill') cap = 'stretch'
    if (cap !== null && rank(cap) < rank(verdict)) {
      verdict = cap
      cappedBy = finding
      reasons.push(`${VERDICT_LABELS[cap]}: the posting requires ${finding.requirement}${profileSays(finding, candidate)}.`)
    }
  }

  const toCheck = [...new Set(unanswered(findings).map(({ requirement }) => requirement))]
  if (toCheck.length > 0 && isGood(verdict)) {
    reasons.push(`Check first, your profile doesn't say: ${toCheck.join('; ')}.`)
  }
  return { verdict, reasons, cappedBy }
}

// '; your profile says Miami, FL': what the gap was judged against
function profileSays (finding: Finding, candidate: FitCandidate | null): string {
  if (candidate === null) return ''
  if (finding.category === 'location' && candidate.location) {
    return `; your profile says ${candidate.location.split(/\s+/).filter(Boolean).join(' ')}`
  }
  if (finding.category === 'experience' && candidate.yearsOfExperience != null) {
    const years = candidate.yearsOfExperience
    return `; your profile says ${years} year${years === 1 ? '' : 's'}`
  }
  return ''
}
