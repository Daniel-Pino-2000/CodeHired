import { z } from 'zod'
import { findTechnology, TECHNOLOGY_SLUGS } from '../ingest/technologies.js'
import { LEVELS, WORK_AUTHORIZATIONS, WORKPLACES } from '../types.js'
import { MAX_TECHNOLOGY_FILTER } from './job.js'

// Forms send '' for a field left blank: that clears it
const emptyToNull = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? null : value)

const optionalText = (max: number) => z.preprocess(emptyToNull, z.string().trim().max(max).nullable().default(null))

// Only web links: the profile shows them as links, so `javascript:` must never get in. `hostname`
// keeps each link to its site ("www.linkedin.com", "linkedin.com", "uk.linkedin.com").
const link = (hostname?: RegExp, site?: string) => z.preprocess(
  emptyToNull,
  z.url({
    protocol: /^https?$/,
    ...(hostname && { hostname }),
    error: site ? `Enter a ${site} link that starts with https://` : 'Enter a link that starts with https://'
  }).max(2048).nullable().default(null)
)

export const MAX_SKILLS = MAX_TECHNOLOGY_FILTER

// Technology slugs from the dictionary jobs are tagged with: anything else could never match a job
const skills = z.array(z.string().trim().toLowerCase())
  .max(MAX_SKILLS, `List at most ${MAX_SKILLS} skills`)
  .transform((slugs) => [...new Set(slugs)])
  .refine((slugs) => slugs.every((slug) => TECHNOLOGY_SLUGS.has(slug)), 'Pick skills from the list')
  .default([])

// Skills the dictionary doesn't have (#181), as typed: shown on the profile, never matched with
// jobs. The web form checks the same rules (apps/web/src/utils/profile.ts).
export const MAX_OTHER_SKILL_LENGTH = 40
export const OTHER_SKILL_PATTERN = /^[\p{L}\p{N} +#./-]+$/u

const otherSkills = z.array(
  z.string().trim()
    .min(1, 'Type a skill')
    .max(MAX_OTHER_SKILL_LENGTH, `Keep each skill to ${MAX_OTHER_SKILL_LENGTH} characters`)
    .regex(OTHER_SKILL_PATTERN, 'Use letters, digits, spaces and + # . / - only')
).max(MAX_SKILLS, `List at most ${MAX_SKILLS} skills`).default([])

// Several values from a fixed list, kept in the list's order without repeats, so a profile reads
// and compares the same however it was sent. null or a value left out means none.
const enumList = <T extends string>(values: readonly [T, ...T[]]) => z.preprocess(
  (value) => value ?? [],
  z.array(z.enum(values)).transform((picked) => values.filter((value) => picked.includes(value)))
)

// PUT /me/profile: the whole profile. A field left out is cleared, like one sent blank.
export const profileSchema = z.object({
  headline: optionalText(120),
  location: optionalText(100),
  bio: z.string().trim().max(2000).default(''),
  skills,
  otherSkills,
  yearsOfExperience: z.preprocess(emptyToNull, z.coerce.number().int().min(0).max(60).nullable().default(null)),
  // Optional and sensitive (#358): blank, or left out, is "prefer not to say"
  workAuthorization: z.preprocess(emptyToNull, z.enum(WORK_AUTHORIZATIONS).nullable().default(null)),
  desiredLevels: enumList(LEVELS),
  desiredWorkplaces: enumList(WORKPLACES),
  links: z.object({
    github: link(/^(www\.)?github\.com$/, 'GitHub'),
    linkedin: link(/^([a-z]{2,3}\.)?linkedin\.com$/, 'LinkedIn'),
    portfolio: link()
  }).default({ github: null, linkedin: null, portfolio: null }),
  resumeUrl: link()
}).transform((profile, ctx) => {
  const { skills, otherSkills } = splitSkills(profile.skills, profile.otherSkills)
  if (skills.length + otherSkills.length > MAX_SKILLS) {
    ctx.addIssue({ code: 'custom', path: ['otherSkills'], message: `List at most ${MAX_SKILLS} skills, counting both lists` })
    return z.NEVER
  }
  return { ...profile, skills, otherSkills }
})

// A name the dictionary knows joins `skills`, so the lists never overlap and it can match jobs.
// The rest keep their first spelling, once each, ignoring case.
function splitSkills (slugs: string[], names: string[]) {
  const skills = [...slugs]
  const otherSkills: string[] = []
  const seen = new Set<string>()
  for (const name of names) {
    const slug = findTechnology(name)
    if (slug) {
      if (!skills.includes(slug)) skills.push(slug)
    } else if (!seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase())
      otherSkills.push(name)
    }
  }
  return { skills, otherSkills }
}

export type ProfileInput = z.infer<typeof profileSchema>
