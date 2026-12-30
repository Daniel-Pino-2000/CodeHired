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
import { builtOn, frameworkNames, tagTechnologies, technologyMentions } from '../ingest/technologies.js'
import type { FitVerdict, Level, Workplace } from '../types.js'
import {
  NO_DEGREE_LISTED, askedBy, eitherYearsOrDegree, experienceInstead, isAfterHire, isForStudents, joinAsked, joinText, judgeDegree, lowestLevel,
  type Asked, type CandidateFit, type Education
} from './degrees.js'
import { either, type FitCandidate } from './fit.js'
import { judgeWorkAuthorization, WORK_AUTHORIZATION_LABELS } from './work-authorization.js'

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

// What stands between two technologies of one choice: "or" ("Python or Go", "Python (or Go)",
// "Python and/or Go", "Python or a language like Go") or a slash. "and" or a new clause ends it
const CHOICE = /^(?:\s+[\w+-]+){0,2}\s*[(,]?\s*or\b(?:\s+[^\s,;:.()]+){0,5}\s*$|^\s*\/\s*$/i
const AND_OR = /\band\s*\/\s*or\b/gi
const AND = /\band\b/i
// A comma, or examples ("SQL databases such as PostgreSQL or MySQL"), carries a choice on
const CARRIES_ON = /^\s*,\s*$|^(?:\s+[\w-]+){0,2}\s*[(,]?\s*(?:such as|like|e\.g\.),?\s*$/i

// Technologies a text lists together, and which of them it offers a choice of
class Group {
  // In parts with a slash between: "React, Java/Kotlin" is React, and Java or Kotlin
  parts: string[][]
  // "Python, Go or Rust": any one of them all
  anyOne = false
  // Pairs with the word "or" between them: "a b"
  either = new Set<string>()

  constructor (slug: string) {
    this.parts = [[slug]]
  }

  get slugs (): string[] {
    return this.parts.flat()
  }

  get isChoice (): boolean {
    return this.anyOne || this.parts.some((part) => part.length > 1)
  }

  // Whether one of `skills` will do in place of `wanted`. What a framework is built on won't
  // ("Java/Spring Boot", "Python, Django or Flask": #357), unless the text says so in words
  // ("C# or .NET")
  accepts (wanted: string, skills: ReadonlySet<string>): boolean {
    const named = this.slugs.includes(wanted)
    const offered = this.parts.filter((part) => this.anyOne || (part.length > 1 && (part.includes(wanted) || !named))).flat()
    return offered.some((slug) =>
      skills.has(slug) && (!builtOn(wanted).has(slug) || this.either.has(`${slug} ${wanted}`) || this.either.has(`${wanted} ${slug}`)))
  }
}

// The technologies a text mentions, as it groups them: "Python, Go or Rust, and AWS" has a choice of
// the first three, then AWS (#301). `also`: see `technologyMentions`
function groups (text: string, also: Iterable<string> = []): Group[] {
  const found: Group[] = []
  let lastEnd = 0
  for (const { start, end, slug } of technologyMentions(text, also)) {
    const between = text.slice(lastEnd, start).replace(AND_OR, 'or')
    const chooses = CHOICE.test(between) && !AND.test(between)
    const group = found.at(-1)
    if (!group || !(chooses || CARRIES_ON.test(between))) {
      found.push(new Group(slug))
    } else if (chooses && !OR_WORD.test(between)) {
      group.parts.at(-1)!.push(slug)
    } else {
      if (chooses) {
        group.anyOne = true
        group.either.add(`${group.parts.at(-1)!.at(-1)} ${slug}`)
      }
      group.parts.push([slug])
    }
    lastEnd = end
  }
  return found
}

// "JavaScript framework": asks for more than the language it names
const FRAMEWORK_WORD = /\b(?:framework|librar(?:y|ie))s?\b/i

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
// Working at the job's own place, whatever the text calls it: its state is the job's (#358)
const AT_THE_JOB = /\bon-?\s?site\b|\boffices?\b|\bhybrid\b|\bin[- ]person\b|\bcommut(?:e|ing|able)\b/i
// Moving there or going there now and then isn't living there
const NOT_LIVING_THERE = /\brelocat|\btravel|\bvisit|\boccasional|\bquarterly\b|\btime\s?zones?\b/i
const SAME_STATE = 'same state, check the commute'

// The fit score's lower bound for each verdict; below the last one, not a fit
const SCORE_BANDS: ReadonlyArray<[number, FitVerdict]> = [[75, 'strong'], [55, 'possible'], [35, 'stretch']]
// With no score (nothing to compare), the verdict starts here
const NO_SCORE_VERDICT: FitVerdict = 'possible'
// The best verdict with no score for a level two or more steps from every wanted one. A score is
// already capped for it (fit.ts's LEVEL_MISMATCH_CAP)
const LEVEL_MISMATCH_VERDICT_CAP: FitVerdict = 'stretch'
// The best verdict for an on-site job when the candidate wants remote, or the reverse
const WORKPLACE_MISMATCH_CAP: FitVerdict = 'stretch'

export type { CandidateFit }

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

// Where the job is, by its listing and not its description
export interface Place {
  location: string
  workplace: Workplace
}

export interface Compared { source: 'resume' | 'profile', text: string }

export interface Finding extends Requirement {
  candidate: CandidateFit
  // Required, and of a kind that can rule the candidate out on its own
  dealBreaker: boolean
  // What the requirement was compared with: "Your resume: BS in Computer Science" (#362)
  compared: Compared | null
  // The resume the user uploaded isn't reviewed yet, or there is none; or the part of the profile
  // they left empty (#358)
  needs: 'resume_review' | 'resume_upload' | 'location' | 'work_authorization' | null
  // A certification to earn once hired: nothing to have, or to check, before applying
  afterHire: boolean
}

const inProfile = (text: string): Compared => ({ source: 'profile', text })

// The requirement's finding, with the user's side of it or what they can add to have one
function judged (requirement: Requirement, candidate: FitCandidate, place: Place | null): Finding {
  const { category, requirement: text, quote, years } = requirement
  let compared: Compared | null = null
  let needs: Finding['needs'] = null
  if (category === 'location') {
    const where = (candidate.location ?? '').split(/\s+/).filter(Boolean).join(' ')
    const wanted = wantedState(requirement, candidate, place)
    if (where) compared = inProfile(wanted !== null && wanted === usState(where, true) ? `${where} (${SAME_STATE})` : where)
    else if (wanted !== null) needs = 'location'
  } else if (category === 'work_authorization') {
    const answer = candidate.workAuthorization ?? null
    const { answerable } = judgeWorkAuthorization(text, quote, answer)
    if (answerable && answer) compared = inProfile(WORK_AUTHORIZATION_LABELS[answer])
    else if (answerable) needs = 'work_authorization'
  } else if (category === 'experience' && years != null) {
    compared = yearsCompared(candidate)
  } else if (category === 'office_days' && candidate.workplaces.length > 0) {
    compared = inProfile(either(candidate.workplaces))
  }
  return { ...finding(requirement, judge(requirement, candidate, place)), compared, needs }
}

// What `judgeYears` read: the profile's years, or else the levels it wants
function yearsCompared ({ yearsOfExperience: years, levels }: FitCandidate): Compared | null {
  if (years != null) return inProfile(`${years} year${years === 1 ? '' : 's'}`)
  return levels.length > 0 ? inProfile(`${either(levels)} level`) : null
}

// How the candidate compares with one requirement, from their profile: 'unknown' wherever that
// can't tell. `place`: the job's own, for a location the requirement doesn't name
export function judge (requirement: Requirement, candidate: FitCandidate, place: Place | null = null): CandidateFit {
  const { category } = requirement
  if (category === 'office_days') return judgeOfficeDays(requirement, candidate)
  if (category === 'experience') {
    // A degree is compared with the resume, in `findingsFor`
    return judgeYears(requirement.years ?? null, candidate)
  }
  if (category === 'required_skill' || category === 'nice_to_have_skill') {
    return judgeSkill(requirement, candidate)
  }
  if (category === 'location') return judgeLocation(requirement, candidate, place)
  if (category === 'work_authorization') {
    return judgeWorkAuthorization(requirement.requirement, requirement.quote, candidate.workAuthorization ?? null).fit
  }
  // Clearance, salary, anything else: the profile can't know
  return 'unknown'
}

function judgeYears (years: number | null, candidate: FitCandidate): CandidateFit {
  if (years !== null && candidate.yearsOfExperience != null) return candidate.yearsOfExperience >= years ? 'meets' : 'gap'
  // Nothing to compare with
  if (years === null || candidate.levels.length === 0) return 'unknown'
  const ceilings = candidate.levels.map((level) => LEVEL_MAX_YEARS[level])
  if (ceilings.some((ceiling) => ceiling === null)) return 'meets'
  return years <= Math.max(...(ceilings as number[])) ? 'meets' : 'gap'
}

// By the technologies the requirement itself names, and by its quote's only when it names none: a
// model may list "AWS" and "Terraform" one by one, each with the whole line as its quote, and the
// user who has AWS meets the first (#301). The quote still says when there is a choice. A framework
// is never met by what it is built on (#357)
function judgeSkill ({ requirement, quote }: Requirement, candidate: FitCandidate): CandidateFit {
  const text = `${requirement} ${quote}`
  const otherSkills = candidate.otherSkills ?? []
  const skills = new Set(candidate.skills)
  const also = hiddenFrameworks(requirement, quote)
  const named = technologiesIn(requirement, also)
  const quoted = technologiesIn(quote, also)
  if (named.size === 0) {
    // "Figma", "Salesforce": met when the user lists it among their other skills (#187).
    // "Strong communication", "distributed systems": the profile can't tell
    if (namesOtherSkill(requirement, otherSkills)) return 'meets'
    if (quoted.size === 0) return namesOtherSkill(text, otherSkills) ? 'meets' : 'unknown'
    return hasAll(quoted, skills, text, also) ? 'meets' : 'gap'
  }
  if (FRAMEWORK_WORD.test(requirement)) {
    // "JavaScript framework", quoting "JS framework (Angular/React/Vue)": one of those
    const frameworks = [...quoted].filter((slug) => [...builtOn(slug)].some((base) => named.has(base)))
    if (frameworks.length > 0 && !frameworks.some((slug) => skills.has(slug))) return 'gap'
  }
  if (hasAll(named, skills, requirement, also)) return 'meets'
  // "Python", quoting "Python or Go", is met by Go. A skill the quote doesn't name ("SQL", quoting
  // "PostgreSQL or MySQL") stands for the choice the quote gives
  const offered = groups(quote, also)
  return [...named].filter((slug) => !skills.has(slug)).every((slug) =>
    offered.some((group) => (group.slugs.includes(slug) || !quoted.has(slug)) && group.accepts(slug, skills)))
    ? 'meets'
    : 'gap'
}

// Whether the skills cover every technology asked for, or one of them when the text says "or" or
// puts a slash between two ("React/Vue", not "CI/CD", "PL/SQL" or "A/B": #242)
function hasAll (asked: ReadonlySet<string>, skills: ReadonlySet<string>, text: string, also: ReadonlySet<string>): boolean {
  const have = [...asked].filter((slug) => skills.has(slug))
  const lacking = [...asked].filter((slug) => !skills.has(slug))
  if (lacking.length === 0) return true
  const choices = groups(text, also).filter((group) => group.isChoice)
  if (have.length === 0 || !(OR_WORD.test(text) || choices.length > 0)) return false
  return lacking.filter((slug) => builtOn(slug).size > 0).every((framework) => {
    const offered = choices.filter((group) => group.slugs.includes(framework))
    // "React, Vue or similar": another framework will do, not a language
    return offered.length > 0
      ? offered.some((group) => group.accepts(framework, skills))
      : have.some((slug) => builtOn(slug).size > 0)
  })
}

const technologiesIn = (text: string, also: ReadonlySet<string>): Set<string> =>
  new Set([...tagTechnologies(text), ...frameworkNames(text).filter((slug) => also.has(slug))])

// The frameworks a skill requirement names in words the dictionary leaves alone, since they mean
// other things elsewhere ("Java Spring", "Ruby on rails": #357). Read only next to a technology: in
// the requirement's own few words any one, in the quote what it is built on
function hiddenFrameworks (requirement: string, quote: string): Set<string> {
  const near = new Set([...tagTechnologies(requirement), ...tagTechnologies(quote)])
  if (near.size === 0) return new Set()
  const inQuote = frameworkNames(quote).filter((slug) => [...builtOn(slug)].some((base) => near.has(base)))
  return new Set([...frameworkNames(requirement), ...inQuote])
}

// The job's technologies the candidate lacks and doesn't need: Vue for a candidate with React, when
// the posting only names it in "Angular/React/Vue" (#357). A finding the candidate meets must quote
// that choice, no finding they don't meet may name it, and every other mention in the title and
// description must be part of a choice too: Angular stays a gap when another line asks for
// "Angular 10+"
export function acceptedInstead (job: { title: string, description: string, technologies: readonly string[] }, findings: readonly Finding[], candidate: FitCandidate): string[] {
  const have = new Set(candidate.skills.filter((slug) => job.technologies.includes(slug)))
  const quoted = new Set<string>()
  const missing = new Set<string>()
  for (const { category, requirement, quote, candidate: fit } of findings) {
    if (category !== 'required_skill' && category !== 'nice_to_have_skill') continue
    const also = hiddenFrameworks(requirement, quote)
    if (fit === 'meets') {
      for (const group of groups(quote, also)) {
        for (const slug of group.slugs) if (group.accepts(slug, have)) quoted.add(slug)
      }
    } else {
      // Some sources run lines together (".NETAngular 10+"), so the text alone can miss it
      for (const slug of technologiesIn(requirement, also)) missing.add(slug)
    }
  }
  const wanted = job.technologies.filter((slug) => quoted.has(slug) && !missing.has(slug) && !have.has(slug))
  if (wanted.length === 0) return []
  const mentions = groups(`${job.title}\n.\n${job.description}`, wanted.filter((slug) => builtOn(slug).size > 0))
  return wanted.filter((slug) => {
    const named = mentions.filter((group) => group.slugs.includes(slug))
    return named.length > 0 && named.every((group) => group.accepts(slug, have))
  })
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
// never compared
function judgeLocation (requirement: Requirement, candidate: FitCandidate, place: Place | null): CandidateFit {
  const wanted = wantedState(requirement, candidate, place)
  const where = usState(candidate.location ?? '', true)
  return wanted === null || where === null || wanted === where ? 'unknown' : 'gap'
}

// The one state the candidate would have to be in. Null for a requirement on where remote workers
// live, and for a remote-only candidate, who is left to the office-days rule. A text that names no
// state but is about the job's own place ("Hybrid, West Palm Beach area offices") means the job's
// (#358)
function wantedState (requirement: Requirement, candidate: FitCandidate, place: Place | null): string | null {
  if (candidate.workplaces.length === 1 && candidate.workplaces[0] === 'remote') return null
  const text = `${requirement.requirement} ${requirement.quote}`
  if (REMOTE.test(text) && !ON_SITE.test(text)) return null
  if (statesIn(text).size > 0) return usState(text)
  if (place === null || place.workplace === 'remote' || NOT_LIVING_THERE.test(text)) return null
  const city = place.location.split(',')[0].trim()
  const namesCity = city.length > 2 && new RegExp(`(?<![a-z0-9])${escapeRegExp(city)}(?![a-z0-9])`, 'i').test(text)
  return AT_THE_JOB.test(text) || namesCity ? usState(place.location, true) : null
}

// The one US state `text` names, as a two-letter code; null for none or more than one. `alone`: the
// whole text is a place, as a profile's location is. It may be a code in any case ("fl"), and a code
// decides over a name, which may be the city's ("Kansas City, MO", #358)
export function usState (text: string, alone = false): string | null {
  const whole = text.trim().toUpperCase()
  if (alone && Object.hasOwn(US_STATES, whole)) return whole
  const codes = codesIn(text)
  const found = alone && codes.length > 0 ? new Set(codes) : statesIn(text)
  return found.size === 1 ? [...found][0] : null
}

const codesIn = (text: string) =>
  [...text.matchAll(STATE_CODE)].map((match) => match[1]).filter((code) => Object.hasOwn(US_STATES, code))

const statesIn = (text: string): Set<string> => new Set([
  ...[...text.matchAll(STATE_NAME)].map((match) => match[1] ? 'DC' : STATE_BY_NAME.get(match[2].toLowerCase().split(/\s+/).join(' '))!),
  ...codesIn(text)
])

const finding = (requirement: Requirement, fit: CandidateFit): Finding => ({
  ...requirement,
  candidate: fit,
  dealBreaker: requirement.required && DEAL_BREAKERS.has(requirement.category),
  compared: null,
  needs: null,
  afterHire: false
})

interface DegreeAsked { requirement: Requirement, asked: Asked }

// Each requirement with how the candidate compares. The degrees a posting requires become one
// finding, where the first of them was, and so do the ones it would like (#362)
export function findingsFor (requirements: readonly Requirement[], candidate: FitCandidate, education: Education, now: Date, place: Place | null = null): Finding[] {
  const degrees = new Map<string, DegreeAsked[]>()
  const places: Array<Finding | DegreeAsked[]> = []
  for (const requirement of requirements) {
    const { category, requirement: text, quote, required, years } = requirement
    const asked = askedBy(category, text, quote)
    if (isAfterHire(category, text, quote)) {
      places.push({ ...finding(requirement, 'unknown'), dealBreaker: false, afterHire: true })
    } else if (asked) {
      // Years beside a degree are a requirement of their own: "Bachelor's and 5+ years" isn't met by
      // "Bachelor's degree" being met
      const key = `${required} ${years != null}`
      const group = degrees.get(key) ?? []
      if (group.length === 0) places.push(group)
      group.push({ requirement, asked })
      degrees.set(key, group)
    } else {
      places.push(judged(requirement, candidate, place))
    }
  }
  // "Master's, or a Bachelor's and 5+ years": the lowest level the posting takes
  const wanted = [...degrees.values()].flat().filter(({ requirement }) => requirement.required).map(({ asked }) => lowestLevel(asked))
  const lowest = wanted.length > 0 ? Math.min(...wanted) : 0
  return places.map((place) => Array.isArray(place) ? degreeFinding(place, lowest, candidate, education, now) : place)
}

// Best first
const FITS: readonly CandidateFit[] = ['meets', 'unknown', 'gap']
const best = (fits: CandidateFit[]) => FITS.find((fit) => fits.includes(fit))!
const worst = (fits: CandidateFit[]) => FITS.findLast((fit) => fits.includes(fit))!

// One finding for the degrees a posting accepts, quoting the one that decided it
function degreeFinding (group: readonly DegreeAsked[], lowest: number, candidate: FitCandidate, education: Education, now: Date): Finding {
  const whole = joinAsked(group.map(({ asked }) => asked))
  const instead = group.some(({ requirement: r }) => experienceInstead(r.requirement) || experienceInstead(r.quote))
  const judged = group.map(({ requirement, asked }) => {
    const text = `${requirement.requirement} ${requirement.quote}`
    // "Related Field", listed on its own, widens the fields beside it
    const rank = lowestLevel(asked)
    const related = asked.levels.size === 1 && asked.levels.get(rank)!.related
    const answer = judgeDegree(related ? { ...asked, levels: new Map([[rank, whole.levels.get(rank)!]]) } : asked, education, now, isForStudents(text))
    // "Or equivalent experience" is never a gap, nor is a level the posting goes below
    const byDegree = answer.fit === 'gap' && (instead || (requirement.required && rank > lowest)) ? 'unknown' : answer.fit
    const byResume: Compared | null = answer.text === null ? null : { source: 'resume', text: answer.text }
    if (requirement.years == null) return { requirement, fit: byDegree, compared: byResume }
    const fits = [byDegree, judgeYears(requirement.years, candidate)]
    const fit = eitherYearsOrDegree(requirement.requirement) ? best(fits) : worst(fits)
    // Decided by the years: the degree says nothing about it
    return { requirement, fit, compared: fit === byDegree ? byResume : yearsCompared(candidate) }
  })
  const fit = best(judged.map((one) => one.fit))
  const { requirement, compared } = judged.find((one) => one.fit === fit)!
  const category = group.some((one) => one.requirement.category === 'experience') ? 'experience' : requirement.category
  const needs = education.status === 'not_reviewed' ? 'resume_review' : education.status === 'no_resume' ? 'resume_upload' : null
  return {
    ...finding({ ...requirement, category, requirement: joinText(group.map((one) => one.requirement.requirement)) }, fit),
    compared,
    needs: fit === 'unknown' ? needs : null
  }
}

export function scoreVerdict (score: number | null): FitVerdict {
  if (score === null) return NO_SCORE_VERDICT
  for (const [bound, verdict] of SCORE_BANDS) {
    if (score >= bound) return verdict
  }
  return 'not_a_fit'
}

// The required findings the profile can't answer: not gaps (#187), but the user must meet them. A
// salary range is nothing to meet, and a certification to earn once hired nothing to meet yet.
export const unanswered = (findings: readonly Finding[]) =>
  findings.filter(({ required, candidate, category, afterHire }) => required && candidate === 'unknown' && category !== 'salary' && !afterHire)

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
// A gap says what it was compared with, and a good verdict ends with the required ones the profile
// can't answer.
export function decide (score: number | null, findings: readonly Finding[], workplaceMismatch: string | null = null, levelMismatch: string | null = null) {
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
      reasons.push(`${VERDICT_LABELS[cap]}: the posting requires ${finding.requirement}${youSay(finding)}.`)
    }
  }

  if (isGood(verdict)) reasons.push(...toCheck(unanswered(findings)))
  return { verdict, reasons, cappedBy }
}

// A line for each thing the user must check, by what stands in the way
function toCheck (findings: readonly Finding[]): string[] {
  const lines = new Map<string, Set<string>>()
  for (const { requirement, compared, needs } of findings) {
    let why = "Check first, your profile doesn't say"
    if (needs === 'resume_review') why = 'Review your resume to check this'
    else if (needs === 'resume_upload') why = 'Upload and review your resume to check this'
    else if (needs === 'location') why = 'Add your location to your profile to check this'
    else if (needs === 'work_authorization') why = 'Add your work authorization to your profile to check this'
    else if (compared?.text === NO_DEGREE_LISTED) why = 'Check first, your resume lists no degree'
    else if (compared) why = `Check first, your ${compared.source} says ${compared.text}`
    lines.set(why, (lines.get(why) ?? new Set()).add(requirement))
  }
  return [...lines].map(([why, asked]) => `${why}: ${[...asked].join('; ')}.`)
}

// '; your profile says Miami, FL': what the gap was judged against
const youSay = ({ compared }: Finding) => compared ? `; your ${compared.source} says ${compared.text}` : ''
