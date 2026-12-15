import type { Row } from '@libsql/client'
import { db } from '../db/database.js'
import type { ProfileInput } from '../schemas/profile.js'
import type { Level, Profile, Workplace } from '../types.js'

const nullableString = (value: unknown) => (value === null || value === undefined ? null : String(value))

// What GET /me/profile answers before the first save
export const EMPTY_PROFILE: Profile = {
  headline: null,
  location: null,
  bio: '',
  skills: [],
  otherSkills: [],
  yearsOfExperience: null,
  desiredLevels: [],
  desiredWorkplaces: [],
  links: { github: null, linkedin: null, portfolio: null },
  resumeUrl: null,
  updatedAt: null
}

function toProfile (row: Row): Profile {
  return {
    headline: nullableString(row.headline),
    location: nullableString(row.location),
    bio: String(row.bio),
    skills: JSON.parse(String(row.skills)) as string[],
    otherSkills: JSON.parse(String(row.other_skills)) as string[],
    yearsOfExperience: row.years_experience === null ? null : Number(row.years_experience),
    desiredLevels: JSON.parse(String(row.desired_levels)) as Level[],
    desiredWorkplaces: JSON.parse(String(row.desired_workplaces)) as Workplace[],
    links: {
      github: nullableString(row.github_url),
      linkedin: nullableString(row.linkedin_url),
      portfolio: nullableString(row.portfolio_url)
    },
    resumeUrl: nullableString(row.resume_url),
    updatedAt: String(row.updated_at)
  }
}

// The candidate profile. The AI match score (#19) reads it with `get` too.
export class ProfileModel {
  static async get (userId: number): Promise<Profile> {
    const { rows } = await db.execute({ sql: 'SELECT * FROM profiles WHERE user_id = ?', args: [userId] })
    return rows.length > 0 ? toProfile(rows[0]) : EMPTY_PROFILE
  }

  // Creates the profile or replaces it whole
  static async save (userId: number, profile: ProfileInput): Promise<Profile> {
    const { rows } = await db.execute({
      sql: `
        INSERT INTO profiles (user_id, headline, location, bio, skills, other_skills, years_experience, desired_levels,
                              desired_workplaces, github_url, linkedin_url, portfolio_url, resume_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET
          headline           = excluded.headline,
          location           = excluded.location,
          bio                = excluded.bio,
          skills             = excluded.skills,
          other_skills       = excluded.other_skills,
          years_experience   = excluded.years_experience,
          desired_levels     = excluded.desired_levels,
          desired_workplaces = excluded.desired_workplaces,
          github_url         = excluded.github_url,
          linkedin_url       = excluded.linkedin_url,
          portfolio_url      = excluded.portfolio_url,
          resume_url         = excluded.resume_url,
          updated_at         = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        RETURNING *
      `,
      args: [
        userId, profile.headline, profile.location, profile.bio, JSON.stringify(profile.skills), JSON.stringify(profile.otherSkills),
        profile.yearsOfExperience, JSON.stringify(profile.desiredLevels), JSON.stringify(profile.desiredWorkplaces),
        profile.links.github, profile.links.linkedin, profile.links.portfolio, profile.resumeUrl
      ]
    })
    return toProfile(rows[0])
  }

  // How many profiles list each other skill (#181), most common first, in one of its spellings
  // (names that differ only in case count as one). Counts only: which profiles is never read.
  // Names fewer than `minProfiles` list are left out, so a one-off entry can't point at anyone.
  static async otherSkillCounts ({ minProfiles = 2, limit = 50 } = {}): Promise<Array<{ name: string, profiles: number }>> {
    const { rows } = await db.execute({
      sql: `
        SELECT MIN(skill.value) AS name, COUNT(DISTINCT profiles.user_id) AS profiles
        FROM profiles, json_each(profiles.other_skills) AS skill
        GROUP BY lower(skill.value)
        HAVING COUNT(DISTINCT profiles.user_id) >= ?
        ORDER BY profiles DESC, lower(name)
        LIMIT ?
      `,
      args: [minProfiles, limit]
    })
    return rows.map((row) => ({ name: String(row.name), profiles: Number(row.profiles) }))
  }
}
