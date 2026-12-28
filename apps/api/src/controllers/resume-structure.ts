import type { Request, Response } from 'express'
import { z } from 'zod'
import { ResumeModel, ResumeStructureModel } from '../models/resume.js'
import type { StructuredResume } from '../types.js'

// The uploaded resume as structured data (#135). The agent reads the file into roles, bullets,
// education, skills and sections (POST /agent/resume/parse, which stores nothing); the user
// reviews and corrects that on the profile, and this saves what they confirm. The user is the
// source of truth here: what they type is theirs. Personal data: it never reaches the logs.

// The agent's limits (apps/agent/codehired_agent/resume_parse.py), with room for what the user adds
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

const L = STRUCTURE_LIMITS
const ID = /^[a-z][0-9]{1,4}$/

const field = z.string().trim().max(L.fieldChars)
const items = z.array(z.object({
  id: z.string().regex(ID),
  text: z.string().trim().min(1).max(L.itemChars),
  // In a section: the title line of the items below it
  title: z.boolean().optional()
})).max(L.items)

const roleSchema = z.object({
  id: z.string().regex(ID),
  title: field,
  company: field,
  location: field,
  start: field,
  end: field,
  bullets: items
}).refine((role) => role.title !== '' || role.company !== '', { message: 'A role needs a title or a company' })

const educationSchema = z.object({
  id: z.string().regex(ID),
  school: field,
  degree: field,
  start: field,
  end: field,
  details: items
}).refine((entry) => entry.school !== '' || entry.degree !== '', { message: 'Education needs a school or a degree' })

const sectionSchema = z.object({
  id: z.string().regex(ID),
  heading: field.min(1),
  items: items.min(1)
})

// The parts every resume has; the others are its sections, by id
const PARTS = ['summary', 'experience', 'education', 'skills']

export const structuredResumeSchema = z.object({
  name: field,
  headline: field,
  summary: items,
  experience: z.array(roleSchema).max(L.roles),
  education: z.array(educationSchema).max(L.education),
  skills: z.array(z.string().trim().min(1).max(L.skillChars)).max(L.skills),
  sections: z.array(sectionSchema).max(L.sections),
  // Absent in a resume read before the order was recorded (#331)
  order: z.array(z.string().max(10)).max(PARTS.length + L.sections).optional()
}).refine((resume) => {
  const ids = allIds(resume)
  return new Set(ids).size === ids.length
}, { message: 'Every role, entry, section and line needs its own id' }).refine((resume) => {
  if (!resume.order) return true
  const parts = new Set([...PARTS, ...resume.sections.map((section) => section.id)])
  return resume.order.length === parts.size && new Set(resume.order).size === parts.size && resume.order.every((part) => parts.has(part))
}, { message: 'The order needs every part of the resume once' })

const putSchema = z.object({
  uploadedAt: z.string().max(40),
  resume: structuredResumeSchema
})

function allIds (resume: StructuredResume) {
  return [
    ...resume.summary.map((item) => item.id),
    ...resume.experience.flatMap((role) => [role.id, ...role.bullets.map((item) => item.id)]),
    ...resume.education.flatMap((entry) => [entry.id, ...entry.details.map((item) => item.id)]),
    ...resume.sections.flatMap((section) => [section.id, ...section.items.map((item) => item.id)])
  ]
}

const CHANGED = 'Your resume file changed since this was read. Read the new file again.'

export class ResumeStructureController {
  static async get (req: Request, res: Response) {
    const userId = req.user!.id
    const file = await ResumeModel.get(userId)
    const reviewed = file ? await ResumeStructureModel.get(userId, file.uploadedAt) : null
    if (!reviewed) return res.status(404).json({ error: 'Your resume has not been reviewed yet' })
    res.set('Cache-Control', 'private, no-store')
    return res.json(reviewed)
  }

  // Saves the reviewed structure for the file it was read from, in place of any before it
  static async put (req: Request, res: Response) {
    const userId = req.user!.id
    const result = putSchema.safeParse(req.body)
    if (!result.success) {
      const message = result.error.issues.find((issue) => issue.code === 'custom')?.message
      return res.status(400).json({ error: message ?? 'Invalid request body' })
    }
    const file = await ResumeModel.get(userId)
    if (!file) return res.status(409).json({ error: 'Upload your resume first' })
    if (file.uploadedAt !== result.data.uploadedAt) return res.status(409).json({ error: CHANGED })
    res.set('Cache-Control', 'private, no-store')
    return res.json(await ResumeStructureModel.save(userId, file.uploadedAt, result.data.resume))
  }
}
