import type { Job } from '../types.js'

export interface AlertEmailInput {
  name: string
  // What the alert searches for, in words ("react, remote")
  label: string
  jobs: readonly Job[]
  // New jobs in all, of which `jobs` are the newest
  total: number
  searchUrl: string
  unsubscribeUrl: string
  siteUrl: string
}

export const escapeHtml = (text: string) => text
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;')

export const jobUrl = (siteUrl: string, job: Job) => `${siteUrl}/jobs/${encodeURIComponent(job.id)}`

export function jobLine (job: Job) {
  return [job.company, job.location || job.workplace].filter(Boolean).join(' · ')
}

// A plain HTML email (inline styles only: mail clients drop <style>) and its text version
export function renderAlertEmail ({ name, label, jobs, total, searchUrl, unsubscribeUrl, siteUrl }: AlertEmailInput) {
  const subject = `${total} new ${total === 1 ? 'job' : 'jobs'} for ${label}`
  const more = total > jobs.length ? `and ${total - jobs.length} more` : ''

  const items = jobs.map((job) => `
        <li style="margin:0 0 16px">
          <a href="${escapeHtml(jobUrl(siteUrl, job))}" style="color:#1d4ed8;font-weight:600;text-decoration:none">${escapeHtml(job.title)}</a><br>
          <span style="color:#4b5563">${escapeHtml(jobLine(job))}</span>
        </li>`).join('')

  const html = `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f9fafb;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111827">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:24px">
      <p style="margin:0 0 16px">Hi ${escapeHtml(name)}, ${escapeHtml(subject.toLowerCase())} on CodeHired:</p>
      <ul style="margin:0;padding:0 0 0 20px">${items}
      </ul>
      <p style="margin:8px 0 0"><a href="${escapeHtml(searchUrl)}" style="color:#1d4ed8">See ${more ? escapeHtml(more) : 'them all'} on CodeHired</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0 16px">
      <p style="margin:0;font-size:13px;color:#6b7280">You get this email because you turned on an alert for ${escapeHtml(label)}. <a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280">Unsubscribe from this alert</a></p>
    </div>
  </body>
</html>
`

  const text = [
    `Hi ${name}, ${subject.toLowerCase()} on CodeHired:`,
    '',
    ...jobs.flatMap((job) => [`${job.title}`, `${jobLine(job)}`, jobUrl(siteUrl, job), '']),
    `See ${more || 'them all'}: ${searchUrl}`,
    '',
    `Unsubscribe from this alert: ${unsubscribeUrl}`,
    ''
  ].join('\n')

  return { subject, html, text }
}
