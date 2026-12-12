// The digest email (#134), assembled by code from the digest's sections: no model writes it, and
// the quotes come from postings (third-party text), so every value is escaped.
import { escapeHtml, jobLine, jobUrl } from '../alerts/email.js'
import type { DigestJob, DigestResponse } from '../types.js'

export interface DigestEmailInput {
  name: string
  digest: Pick<DigestResponse, 'worthApplying' | 'ruledOut' | 'notChecked' | 'total' | 'toConfirm'>
  siteUrl: string
  unsubscribeUrl: string
}

const LINK = 'color:#1d4ed8'
const MUTED = 'color:#4b5563'

const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`

export function digestSubject ({ worthApplying, ruledOut, notChecked, total }: Omit<DigestEmailInput['digest'], 'toConfirm'>) {
  if (worthApplying.length > 0) return `${plural(worthApplying.length, 'new job')} worth applying to`
  return `${plural(Math.max(total, ruledOut.length + notChecked.length), 'new job')} for your skills`
}

function htmlItem (siteUrl: string, job: DigestJob, note: string) {
  return `
        <li style="margin:0 0 16px">
          <a href="${escapeHtml(jobUrl(siteUrl, job))}" style="${LINK};font-weight:600;text-decoration:none">${escapeHtml(job.title)}</a><br>
          <span style="${MUTED}">${escapeHtml(jobLine(job))}</span><br>
          <span>${escapeHtml(job.why)}</span>${note}
        </li>`
}

const htmlQuote = (label: string, quote: string) =>
  `<br><span style="${MUTED}">${escapeHtml(label)} “${escapeHtml(quote)}”</span>`

function htmlSection (title: string, intro: string, items: string[]) {
  if (items.length === 0) return ''
  return `
      <h2 style="font-size:16px;margin:24px 0 4px">${escapeHtml(title)}</h2>
      <p style="margin:0 0 12px;${MUTED}">${escapeHtml(intro)}</p>
      <ul style="margin:0;padding:0 0 0 20px">${items.join('')}
      </ul>`
}

const SAVES = ['Saves to confirm', 'CodeHired suggests saving these jobs to your applications. Nothing is saved until you confirm it on CodeHired.'] as const

const SECTIONS = {
  worthApplying: ['Worth applying to', 'A good fit, and nothing in the posting rules you out.'],
  ruledOut: ['Looks good, but...', 'A good fit score, but the posting asks for something your profile doesn\'t have.'],
  notChecked: ['Also new for you', 'A good fit score; the agent hasn\'t read these postings yet.']
} as const

export function renderDigestEmail ({ name, digest, siteUrl, unsubscribeUrl }: DigestEmailInput) {
  const subject = digestSubject(digest)
  const recommendedUrl = `${siteUrl}/recommendations`
  const todayUrl = `${siteUrl}/today`
  // The links only open the page: the user confirms there, signed in. Never a link that saves,
  // since mail clients and scanners open links on their own.
  const savesUrl = `${siteUrl}/today#saves`
  const saves = digest.toConfirm

  const html = `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f9fafb;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111827">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:24px">
      <p style="margin:0">Hi ${escapeHtml(name)}, here is what's new on CodeHired for your skills.</p>${
      htmlSection(...SECTIONS.worthApplying, digest.worthApplying.map((job) =>
        htmlItem(siteUrl, job, job.toCheck.map((r) => htmlQuote('Check first:', r.quote)).join(''))))}${
      htmlSection(...SECTIONS.ruledOut, digest.ruledOut.map((job) =>
        htmlItem(siteUrl, job, job.ruledOutBy ? htmlQuote('The posting says:', job.ruledOutBy.quote) : '')))}${
      htmlSection(...SECTIONS.notChecked, digest.notChecked.map((job) => htmlItem(siteUrl, job, '')))}${
      saves.length === 0
        ? ''
        : htmlSection(...SAVES, saves.map((save) => `
        <li style="margin:0 0 8px">${escapeHtml(save.summary)}</li>`)) + `
      <p style="margin:0"><a href="${escapeHtml(savesUrl)}" style="${LINK};font-weight:600">Confirm or turn them down on CodeHired</a></p>`}
      <p style="margin:24px 0 0"><a href="${escapeHtml(todayUrl)}" style="${LINK}">Open today's jobs on CodeHired</a> · <a href="${escapeHtml(recommendedUrl)}" style="${LINK}">Everything recommended for you</a></p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0 16px">
      <p style="margin:0;font-size:13px;color:#6b7280">You get this email because you turned on the job digest. Quotes come from the postings; CodeHired compares them with your profile, so check anything it can't know (such as citizenship or clearance). <a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a></p>
    </div>
  </body>
</html>
`

  const textItem = (job: DigestJob, notes: string[]) => [job.title, jobLine(job), job.why, ...notes, jobUrl(siteUrl, job), '']
  const textSection = (title: string, intro: string, lines: string[]) => lines.length === 0 ? [] : [title.toUpperCase(), intro, '', ...lines]

  const text = [
    `Hi ${name}, here is what's new on CodeHired for your skills.`,
    '',
    ...textSection(...SECTIONS.worthApplying, digest.worthApplying.flatMap((job) => textItem(job, job.toCheck.map((r) => `Check first: "${r.quote}"`)))),
    ...textSection(...SECTIONS.ruledOut, digest.ruledOut.flatMap((job) => textItem(job, job.ruledOutBy ? [`The posting says: "${job.ruledOutBy.quote}"`] : []))),
    ...textSection(...SECTIONS.notChecked, digest.notChecked.flatMap((job) => textItem(job, []))),
    ...textSection(...SAVES, saves.length === 0 ? [] : [...saves.map((save) => `- ${save.summary}`), `Confirm or turn them down: ${savesUrl}`, '']),
    `Today's jobs: ${todayUrl}`,
    `Everything recommended for you: ${recommendedUrl}`,
    '',
    `Unsubscribe: ${unsubscribeUrl}`,
    ''
  ].join('\n')

  return { subject, html, text }
}
