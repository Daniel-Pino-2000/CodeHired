// How well a job fits a candidate, by fixed rules: the same rule as the agent's `score_fit`
// (apps/agent/codehired_agent/tools/fit.py), ported line by line. No model is involved, so the
// same job and candidate always give the same answer.
//
// Both ports are tested against the same cases, packages/shared/fit-vectors.json: change the rule
// in both places and add a case there, or CI fails.
//
// Three parts, each worth 0 to 1, weighted:
// - skills (70): the share of the job's technologies the candidate has. A technology named in the
//   title is a core requirement and counts double.
// - level (20): one of the wanted levels 1, one step from the nearest 0.5, further 0. Two or more
//   steps from every wanted level also caps the whole score at LEVEL_MISMATCH_CAP.
// - workplace (10): one of the wanted workplaces 1, hybrid against remote or onsite 0.5, remote
//   against onsite 0.
// A part with nothing to compare (no technologies, any level, any workplace) is left out and the
// others are re-weighted. With no part left the score is null.
import { tagTechnologies } from '../ingest/technologies.js'
import { LEVELS } from '../types.js'
import type { FitMatch, JobFit, Level, WorkAuthorization, Workplace } from '../types.js'

export const WEIGHT_SKILLS = 70
export const WEIGHT_LEVEL = 20
export const WEIGHT_WORKPLACE = 10
const CORE_TECHNOLOGY_WEIGHT = 2
export const LEVEL_MISMATCH_CAP = 50

export interface FitCandidate {
  skills: readonly string[]
  // Empty when any will do
  levels: readonly Level[]
  workplaces: readonly Workplace[]
  // From the profile, for the fit check's location and years rules (#171); fit scores ignore them
  location?: string | null
  yearsOfExperience?: number | null
  // Skills the dictionary doesn't have, as typed ("Figma"): fit scores ignore them, and the fit
  // check counts a requirement naming one as met (#187)
  otherSkills?: readonly string[]
  // Only when the user said (#358): the fit check compares it, and nothing logs or shows it to others
  workAuthorization?: WorkAuthorization | null
}

export interface FitJob {
  title: string
  technologies: readonly string[]
  level: Level
  workplace: Workplace
}

// 'junior', 'intern or junior', 'remote, hybrid or onsite'
export const either = (values: readonly string[]) =>
  values.length < 2 ? values.join('') : `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`

// Rounds halves up, as the agent does: Python's round() would round them to even
const roundScore = (value: number) => Math.floor(value + 0.5)

function levelMatch (job: Level, wanted: readonly Level[]): [FitMatch, number | null, number | null] {
  if (wanted.length === 0) return ['unknown', null, null]
  const steps = Math.min(...wanted.map((level) => Math.abs(LEVELS.indexOf(job) - LEVELS.indexOf(level))))
  if (steps === 0) return ['match', 1, 0]
  if (steps === 1) return ['close', 0.5, 1]
  return ['mismatch', 0, steps]
}

function workplaceMatch (job: Workplace, wanted: readonly Workplace[]): [FitMatch, number | null] {
  if (wanted.length === 0) return ['unknown', null]
  if (wanted.includes(job)) return ['match', 1]
  if (job === 'hybrid' || wanted.includes('hybrid')) return ['close', 0.5]
  return ['mismatch', 0]
}

export function scoreFit (job: FitJob, candidate: FitCandidate): JobFit {
  const have = new Set(candidate.skills)
  const matched = job.technologies.filter((technology) => have.has(technology))
  const missing = job.technologies.filter((technology) => !have.has(technology))

  const parts: Array<[number, number]> = []
  const reasons: string[] = []

  if (job.technologies.length > 0) {
    const core = new Set(tagTechnologies(job.title))
    // Each technology once, like the agent's dict
    const weight = new Map(job.technologies.map((technology) => [technology, core.has(technology) ? CORE_TECHNOLOGY_WEIGHT : 1]))
    const total = [...weight.values()].reduce((sum, value) => sum + value, 0)
    const share = matched.reduce((sum, technology) => sum + weight.get(technology)!, 0) / total
    parts.push([WEIGHT_SKILLS, share])
    reasons.push(`${matched.length} of ${job.technologies.length} technologies match`)
  } else {
    reasons.push('the job lists no technologies')
  }

  const [level, levelValue, steps] = levelMatch(job.level, candidate.levels)
  if (levelValue !== null) {
    parts.push([WEIGHT_LEVEL, levelValue])
    if (level !== 'match') reasons.push(`the job is ${job.level}, they want ${either(candidate.levels)}`)
  }

  const [workplace, workplaceValue] = workplaceMatch(job.workplace, candidate.workplaces)
  if (workplaceValue !== null) {
    parts.push([WEIGHT_WORKPLACE, workplaceValue])
    if (workplace !== 'match') reasons.push(`the job is ${job.workplace}, they want ${either(candidate.workplaces)}`)
  }

  let score: number | null = null
  // Level and workplace alone say nothing about the skills: no technologies, no score (#319)
  if (job.technologies.length > 0) {
    const weighted = parts.reduce((sum, [w, v]) => sum + w * v, 0)
    const weights = parts.reduce((sum, [w]) => sum + w, 0)
    score = roundScore(100 * weighted / weights)
    if (steps !== null && steps >= 2) {
      score = Math.min(score, LEVEL_MISMATCH_CAP)
      reasons.push('the level gap caps the score')
    }
  }

  return {
    score,
    matchedSkills: matched,
    missingSkills: missing,
    levelMatch: level,
    workplaceMatch: workplace,
    reason: `${score === null ? 'Score unavailable: ' : `${score}/100: `}${reasons.join('; ')}.`
  }
}
