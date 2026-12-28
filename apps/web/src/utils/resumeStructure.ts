import type { ResumeItem, StructuredResume } from '@codehired/shared/api'

// Helpers for the structured-resume review (#135): the checks the API makes, made first, and the
// clean-up before saving. The API's limits are in apps/api/src/controllers/resume-structure.ts.

export const STRUCTURE_LIMITS = {
  roles: 30,
  education: 15,
  sections: 15,
  items: 60,
  skills: 100,
  fieldChars: 200,
  skillChars: 120,
  itemChars: 1000
} as const

export function allIds (resume: StructuredResume) {
  return [
    ...resume.summary.map((item) => item.id),
    ...resume.experience.flatMap((role) => [role.id, ...role.bullets.map((item) => item.id)]),
    ...resume.education.flatMap((entry) => [entry.id, ...entry.details.map((item) => item.id)]),
    ...resume.sections.flatMap((section) => [section.id, ...section.items.map((item) => item.id)])
  ]
}

// The highest number in the resume's ids (`b12` → 12): new ids count on from there, so an id the
// user adds never repeats one the resume has
export function highestId (resume: StructuredResume) {
  return allIds(resume).reduce((max, id) => Math.max(max, Number(id.slice(1)) || 0), 0)
}

// Commas and new lines separate skills, but not inside brackets: "LLM APIs (Groq, Ollama)" is one
// skill (#317). A bracket that never closes, or was never opened, separates nothing
export function splitSkills (text: string) {
  const skills = text.split('\n').flatMap((line) => line.match(/(?:\([^()]*\)|\[[^[\]]*\]|[^,])+/g) ?? [])
  return [...new Set(skills.map((skill) => skill.trim()).filter(Boolean))]
}

// The parts every resume has, in the order of one saved without an order (before #331). In step with
// the agent's resume_parse.py (_PARTS_IN_ORDER)
const DEFAULT_ORDER = ['summary', 'experience', 'education', 'skills']

// Every part of the resume once, in the order it is shown and downloaded: the saved order, without
// the sections that are gone and with those it doesn't name last
export function resumeOrder ({ order = [], sections }: Pick<StructuredResume, 'order' | 'sections'>): string[] {
  const parts = [...DEFAULT_ORDER, ...sections.map((section) => section.id)]
  return [...new Set([...order.filter((part) => parts.includes(part)), ...parts])]
}

// The section moved right above the one before it in the list, wherever that one is in the resume
export function moveSectionUp (resume: StructuredResume, index: number): Pick<StructuredResume, 'order' | 'sections'> {
  const moved = resume.sections[index]
  const above = resume.sections[index - 1]
  if (!moved || !above) return resume
  const sections = [...resume.sections.slice(0, index - 1), moved, above, ...resume.sections.slice(index + 1)]
  if (!resume.order) return { sections }
  const order = resumeOrder(resume).filter((part) => part !== moved.id)
  order.splice(order.indexOf(above.id), 0, moved.id)
  return { sections, order }
}

const trimItems = (items: ResumeItem[]) =>
  items.map((item) => ({ ...item, text: item.text.trim() })).filter((item) => item.text !== '')

// What is saved: fields trimmed, empty lines and empty sections left out
export function cleanResume (resume: StructuredResume): StructuredResume {
  const sections = resume.sections
    .map((section) => ({ ...section, heading: section.heading.trim(), items: trimItems(section.items) }))
    .filter((section) => section.items.length > 0)
  return {
    name: resume.name.trim(),
    headline: resume.headline.trim(),
    summary: trimItems(resume.summary),
    experience: resume.experience.map((role) => ({
      ...role,
      title: role.title.trim(),
      company: role.company.trim(),
      location: role.location.trim(),
      start: role.start.trim(),
      end: role.end.trim(),
      bullets: trimItems(role.bullets)
    })),
    education: resume.education.map((entry) => ({
      ...entry,
      school: entry.school.trim(),
      degree: entry.degree.trim(),
      start: entry.start.trim(),
      end: entry.end.trim(),
      details: trimItems(entry.details)
    })),
    skills: resume.skills.map((skill) => skill.trim()).filter(Boolean),
    sections,
    // A resume saved without an order keeps the one it is downloaded in today
    ...(resume.order && { order: resumeOrder({ order: resume.order, sections }) })
  }
}

// What the user must fix before saving, by the id of the role, entry or section (or `skills`)
export function structureErrors (resume: StructuredResume): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const role of resume.experience) {
    if (!role.title && !role.company) errors[role.id] = 'Give this role a title or a company, or remove it.'
  }
  for (const entry of resume.education) {
    if (!entry.school && !entry.degree) errors[entry.id] = 'Give this a school or a degree, or remove it.'
  }
  for (const section of resume.sections) {
    if (!section.heading) errors[section.id] = 'Give this section a heading, or remove it.'
  }
  const longSkill = resume.skills.find((skill) => skill.length > STRUCTURE_LIMITS.skillChars)
  if (longSkill) errors.skills = `"${longSkill.slice(0, 30)}…" is too long for a skill. Separate skills with commas.`
  else if (resume.skills.length > STRUCTURE_LIMITS.skills) errors.skills = `Up to ${STRUCTURE_LIMITS.skills} skills.`
  return errors
}
