// How a recommended job's fit score reads on its card. Only type imports (Node drops them), so
// `node --test` runs this file.
import type { FitMatch, JobFit } from '@codehired/shared/api'

const LEVEL: Record<FitMatch, string | null> = {
  match: 'your level',
  close: 'one level off',
  mismatch: 'not your level',
  unknown: null
}

const WORKPLACE: Record<FitMatch, string | null> = {
  match: 'your workplace',
  close: 'a close workplace',
  mismatch: 'not your workplace',
  unknown: null
}

// "React, TypeScript and Node.js"
export const listOf = (items: string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

// The score's band, for its color: strong from 75, fair from 50
export function fitBand (score: number | null) {
  if (score === null) return 'none'
  if (score >= 75) return 'strong'
  if (score >= 50) return 'fair'
  return 'weak'
}

// "Why this score": "Uses React and TypeScript · your level · not your workplace". `label` turns a
// technology slug into its name.
export function fitReasons (fit: JobFit, label: (slug: string) => string) {
  const skills = fit.matchedSkills.length > 0
    ? `Uses ${listOf(fit.matchedSkills.map(label))}`
    : fit.missingSkills.length > 0 ? 'No skills in common' : 'Names no technologies to score'
  return [skills, LEVEL[fit.levelMatch], WORKPLACE[fit.workplaceMatch]].filter(Boolean).join(' · ')
}
