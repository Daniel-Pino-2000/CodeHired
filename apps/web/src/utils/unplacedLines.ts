import type { ResumeItem, StructuredResume } from '@codehired/shared/api'
import { splitSkills } from './resumeStructure.ts'

// Which of the lines the reading placed nowhere the user still has to add (#328).

// Case, punctuation and spacing don't count: a line typed by hand rarely has the same ones
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}+#%]+/gu) ?? []

// Each text of the resume a line can be added to, by an id that stays the same while it's edited
function parts (resume: StructuredResume) {
  const texts = new Map<string, string[]>()
  const add = (items: ResumeItem[]) => items.forEach((item) => texts.set(item.id, wordsOf(item.text)))
  add(resume.summary)
  resume.experience.forEach((role) => add(role.bullets))
  resume.education.forEach((entry) => add(entry.details))
  resume.sections.forEach((section) => {
    texts.set(section.id, wordsOf(section.heading))
    add(section.items)
  })
  texts.set('name', wordsOf(resume.name))
  texts.set('headline', wordsOf(resume.headline))
  // A header line goes into several fields: "Engineer, Initech, 2020 - 2024"
  const fields = new Map<string, string[]>()
  resume.experience.forEach((r) => fields.set(r.id, wordsOf([r.title, r.company, r.location, r.start, r.end].join(' '))))
  resume.education.forEach((e) => fields.set(e.id, wordsOf([e.degree, e.school, e.start, e.end].join(' '))))
  return { texts, fields, skills: new Set(resume.skills.map((skill) => wordsOf(skill).join(' '))) }
}

const contains = (text: string[], line: string[]) => ` ${text.join(' ')} `.includes(` ${line.join(' ')} `)

// The lines that aren't in the draft yet. A line counts as added only where the reading didn't
// have it already: "Python" placed nowhere stays listed though a bullet names Python. A line the
// resume has twice leaves the list once for each time it is added.
export function stillUnplaced (unplaced: string[], read: StructuredResume, draft: StructuredResume): string[] {
  const before = parts(read)
  const now = parts(draft)
  const added = (line: string) => {
    const words = wordsOf(line)
    if (words.length === 0) return 0
    const isNew = (old: Map<string, string[]>, holds: (text: string[]) => boolean) =>
      ([id, text]: [string, string[]]) => holds(text) && !holds(old.get(id) ?? [])
    const inText = [...now.texts].filter(isNew(before.texts, (text) => contains(text, words)))
    const inFields = [...now.fields].filter(isNew(before.fields, (text) => words.every((word) => text.includes(word))))
    // "Cloud: AWS, Docker" is added when each of its skills is
    const skills = splitSkills(line.replace(/^[^:(]{1,30}:\s+/, '')).map((skill) => wordsOf(skill).join(' '))
    const inSkills = skills.every((skill) => now.skills.has(skill)) && !skills.every((skill) => before.skills.has(skill))
    return inText.length + inFields.length + (inSkills ? 1 : 0)
  }
  const seen = new Map<string, number>()
  return unplaced.filter((line) => {
    const key = wordsOf(line).join(' ')
    const nth = (seen.get(key) ?? 0) + 1
    seen.set(key, nth)
    return nth > added(line)
  })
}
