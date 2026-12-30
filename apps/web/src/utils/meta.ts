import type { Job } from '@codehired/shared/api'
import { employmentTypeLabel, formatSalary, levelLabel, technologyLabel, workplaceLabel } from './format.ts'

// Search results show about 155 characters of a description
export const DESCRIPTION_MAX = 155

// Cut at a word, with an ellipsis, when longer than the max
export function clip (text: string, max = DESCRIPTION_MAX) {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max - 1)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,.;:]+$/, '')}…`
}

// A job page's description: what a search result or a link preview says about the job.
// "Mid-level full-time remote job at Acme in Austin, TX. $120K – $150K / year. React, TypeScript, Node.js."
export function jobDescription (job: Pick<Job, 'company' | 'location' | 'level' | 'employmentType' | 'workplace' | 'salaryMin' | 'salaryMax' | 'currency' | 'technologies'> & Partial<Pick<Job, 'salaryReadAs'>>) {
  const kind = [levelLabel(job.level), employmentTypeLabel(job.employmentType).toLowerCase(), workplaceLabel(job.workplace).toLowerCase()].join(' ')
  const place = job.location ? ` in ${job.location}` : ''
  const salary = formatSalary(job)
  const stack = job.technologies.slice(0, 5).map(technologyLabel).join(', ')
  return clip([`${kind} job at ${job.company}${place}.`, salary && `${salary}.`, stack && `${stack}.`].filter(Boolean).join(' '))
}
