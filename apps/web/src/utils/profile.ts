// Pure helpers for the candidate profile (/me/profile). Only type imports (Node drops them), so
// `node --test` runs them.
import type { Level, Profile, ProfileLinks, WorkAuthorization, Workplace } from '@codehired/shared/api'

// The same limits as the API's schema (apps/api/src/schemas/profile.ts)
// `skills` caps both lists together, the dictionary's and the other skills
export const PROFILE_LIMITS = { headline: 120, location: 100, bio: 2000, skills: 20, otherSkill: 40, url: 2048, yearsOfExperience: 60 }

// The characters another skill may have, as the API's OTHER_SKILL_PATTERN
const OTHER_SKILL_PATTERN = /^[\p{L}\p{N} +#./-]+$/u

interface LinkRules {
  // Only links to this site
  hostname?: RegExp
  site?: string
  example?: string
}

// The form's link fields are named like the API's field errors (`links.github`), so a 400 lands
// next to its field
type LinkField = `links.${keyof ProfileLinks}`

// `hostname` matches the API's check
const LINK_FIELDS: Record<LinkField, LinkRules> = {
  'links.github': { hostname: /^(www\.)?github\.com$/, site: 'GitHub', example: 'https://github.com/…' },
  'links.linkedin': { hostname: /^([a-z]{2,3}\.)?linkedin\.com$/, site: 'LinkedIn', example: 'https://www.linkedin.com/in/…' },
  'links.portfolio': {}
}

// The profile form's fields: text as inputs hold it ('' for not set), the skills' slugs and the
// other skills' names
export interface ProfileFormValues extends Record<LinkField, string> {
  headline: string
  location: string
  bio: string
  skills: string[]
  otherSkills: string[]
  yearsOfExperience: string
  // '' is "prefer not to say"
  workAuthorization: WorkAuthorization | ''
  desiredLevels: Level[]
  desiredWorkplaces: Workplace[]
  resumeUrl: string
}

export type ProfileField = keyof ProfileFormValues
export type ProfileErrors = Partial<Record<ProfileField, string>>

// PUT /me/profile: the whole profile. Blank text is sent as '', which the API stores as "not set".
export interface ProfileBody {
  headline: string
  location: string
  bio: string
  skills: string[]
  otherSkills: string[]
  yearsOfExperience: number | null
  workAuthorization: WorkAuthorization | null
  desiredLevels: Level[]
  desiredWorkplaces: Workplace[]
  links: Record<keyof ProfileLinks, string>
  resumeUrl: string
}

export function toFormValues (profile: Partial<Profile> | null | undefined): ProfileFormValues {
  return {
    headline: profile?.headline ?? '',
    location: profile?.location ?? '',
    bio: profile?.bio ?? '',
    skills: profile?.skills ?? [],
    otherSkills: profile?.otherSkills ?? [],
    yearsOfExperience: profile?.yearsOfExperience == null ? '' : String(profile.yearsOfExperience),
    workAuthorization: profile?.workAuthorization ?? '',
    desiredLevels: profile?.desiredLevels ?? [],
    desiredWorkplaces: profile?.desiredWorkplaces ?? [],
    'links.github': profile?.links?.github ?? '',
    'links.linkedin': profile?.links?.linkedin ?? '',
    'links.portfolio': profile?.links?.portfolio ?? '',
    resumeUrl: profile?.resumeUrl ?? ''
  }
}

const linkEntries = Object.entries(LINK_FIELDS) as [LinkField, LinkRules][]

export function toRequestBody (values: ProfileFormValues): ProfileBody {
  const years = values.yearsOfExperience.trim()
  return {
    headline: values.headline.trim(),
    location: values.location.trim(),
    bio: values.bio.trim(),
    skills: values.skills,
    otherSkills: values.otherSkills,
    yearsOfExperience: years === '' ? null : Number(years),
    workAuthorization: values.workAuthorization === '' ? null : values.workAuthorization,
    desiredLevels: values.desiredLevels,
    desiredWorkplaces: values.desiredWorkplaces,
    links: {
      github: values['links.github'].trim(),
      linkedin: values['links.linkedin'].trim(),
      portfolio: values['links.portfolio'].trim()
    },
    resumeUrl: values.resumeUrl.trim()
  }
}

function linkError (value: string, { hostname, site, example }: LinkRules = {}) {
  let url
  try {
    url = new URL(value)
  } catch {
    return 'Enter a link that starts with https://'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Enter a link that starts with https://'
  if (hostname && !hostname.test(url.hostname)) return `Enter a ${site} link, like ${example}`
  if (value.length > PROFILE_LIMITS.url) return 'This link is too long'
  return null
}

// Catches most mistakes before a request; the API checks again
export function validateProfile (values: ProfileFormValues) {
  const errors: ProfileErrors = {}
  for (const name of ['headline', 'location', 'bio'] as const) {
    if (values[name].trim().length > PROFILE_LIMITS[name]) errors[name] = `Use at most ${PROFILE_LIMITS[name]} characters`
  }

  const years = values.yearsOfExperience.trim()
  if (years !== '' && !(/^\d+$/.test(years) && Number(years) <= PROFILE_LIMITS.yearsOfExperience)) {
    errors.yearsOfExperience = `Enter a whole number from 0 to ${PROFILE_LIMITS.yearsOfExperience}`
  }

  if (values.skills.length > PROFILE_LIMITS.skills) errors.skills = `List at most ${PROFILE_LIMITS.skills} skills`
  const otherSkillProblem = values.otherSkills.map(otherSkillError).find(Boolean)
  if (otherSkillProblem) errors.otherSkills = otherSkillProblem
  else if (values.skills.length + values.otherSkills.length > PROFILE_LIMITS.skills) {
    errors.otherSkills = `List at most ${PROFILE_LIMITS.skills} skills, counting both lists`
  }

  const links: [LinkField | 'resumeUrl', LinkRules][] = [...linkEntries, ['resumeUrl', {}]]
  for (const [name, rules] of links) {
    const value = values[name].trim()
    const error = value && linkError(value, rules)
    if (error) errors[name] = error
  }
  return errors
}

// The technology a typed name means: its label ("Node.js"), its slug ("node") or, with `aliases`
// (slug → a regex for the whole name), an alias ("NodeJS"), any case. Null when the dictionary
// (`labels`, slug → label) has no such technology. The API's `findTechnology` does the same.
export function findSkill (text: string, labels: Record<string, string>, aliases: Record<string, RegExp> = {}) {
  const typed = text.trim()
  const wanted = typed.toLowerCase()
  if (!wanted) return null
  if (Object.hasOwn(labels, wanted)) return wanted
  return Object.keys(labels).find((slug) => labels[slug]?.toLowerCase() === wanted) ??
    Object.keys(aliases).find((slug) => aliases[slug]?.test(typed)) ??
    null
}

// Why a name can't be another skill (#181), or null when it can: the API's rules
export function otherSkillError (name: string) {
  const trimmed = name.trim()
  if (!trimmed) return 'Type a skill'
  if (trimmed.length > PROFILE_LIMITS.otherSkill) return `Keep each skill to ${PROFILE_LIMITS.otherSkill} characters`
  if (!OTHER_SKILL_PATTERN.test(trimmed)) return 'Use letters, digits, spaces and + # . / - only'
  return null
}

// GET /jobs filters "Jobs for you" picks jobs by
export interface JobsForYouFilters {
  // Values separated by commas: jobs that match any of them
  technology?: string
  level?: string
  workplace?: string
}

type ProfilePicks = Pick<Profile, 'skills' | 'desiredLevels' | 'desiredWorkplaces'>

// GET /jobs filters for "Jobs for you": jobs that use any of the profile's skills, at any of its
// levels and workplaces. Null when the profile has none of the three: there is nothing to go on.
export function jobsForYouFilters (profile: ProfilePicks | null | undefined): JobsForYouFilters | null {
  if (!profile) return null
  const filters: JobsForYouFilters = {}
  if (profile.skills?.length) filters.technology = profile.skills.join(',')
  if (profile.desiredLevels?.length) filters.level = profile.desiredLevels.join(',')
  if (profile.desiredWorkplaces?.length) filters.workplace = profile.desiredWorkplaces.join(',')
  return Object.keys(filters).length > 0 ? filters : null
}

// The search page with those filters: `/search?technology=react,node&level=intern,junior`. The commas are
// kept as they are, so the link reads well when shared.
export function jobsForYouPath (profile: ProfilePicks | null | undefined) {
  const filters = jobsForYouFilters(profile)
  return filters ? `/search?${new URLSearchParams({ ...filters })}`.replaceAll('%2C', ',') : '/search'
}

// The links to show, in order, skipping the ones not set
export function profileLinks (profile: { links: Partial<Record<keyof ProfileLinks, string | null>>, resumeUrl: string | null }) {
  return ([
    ['GitHub', profile.links.github],
    ['LinkedIn', profile.links.linkedin],
    ['Portfolio', profile.links.portfolio],
    ['Resume', profile.resumeUrl]
  ] as const).flatMap(([label, url]) => (url ? [{ label, url }] : []))
}

// "4 years of experience"
export function experienceLabel (years: number | null | undefined) {
  if (years == null) return null
  if (years === 0) return 'New to the field'
  return `${years} ${years === 1 ? 'year' : 'years'} of experience`
}
