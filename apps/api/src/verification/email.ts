import { escapeHtml } from '../alerts/email.js'
import { TOKEN_HOURS } from '../models/email-verification.js'

export interface VerificationEmailInput {
  name: string
  link: string
  // For an account made before verification existed: the end of its grace period
  verifyBy?: string | null
}

// `December 28, 2026`, in UTC like the stored time
const formatDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

// The link goes to the web app's /verify-email page, which POSTs the token: a mail scanner that
// opens the link can't use it up
export const verificationLink = (siteUrl: string, token: string) => `${siteUrl}/verify-email?token=${encodeURIComponent(token)}`

// A plain HTML email (inline styles only: mail clients drop <style>) and its text version
export function renderVerificationEmail ({ name, link, verifyBy }: VerificationEmailInput) {
  const subject = 'Verify your email for CodeHired'
  const intro = verifyBy
    ? `CodeHired now asks every account to confirm its email address. Confirm yours by ${formatDay(verifyBy)} to keep getting job alerts and the daily digest, and to keep using the AI features.`
    : 'Confirm your email address to get job alerts and the daily digest, and to use the AI features.'
  const expiry = `The link works once and expires in ${TOKEN_HOURS} hours. You can send a new one from CodeHired at any time.`
  const ignore = "If you didn't sign up for CodeHired, ignore this email: nothing happens without a click."

  const html = `<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f9fafb;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111827">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:24px">
      <p style="margin:0 0 16px">Hi ${escapeHtml(name)},</p>
      <p style="margin:0 0 16px">${escapeHtml(intro)}</p>
      <p style="margin:0 0 16px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#c7380a;color:#ffffff;font-weight:600;text-decoration:none;padding:10px 16px;border-radius:6px">Verify my email</a></p>
      <p style="margin:0 0 16px;font-size:14px;color:#4b5563">${escapeHtml(expiry)}</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0 16px">
      <p style="margin:0;font-size:13px;color:#6b7280">${escapeHtml(ignore)}</p>
    </div>
  </body>
</html>
`

  const text = [
    `Hi ${name},`,
    '',
    intro,
    '',
    `Verify my email: ${link}`,
    '',
    expiry,
    '',
    ignore,
    ''
  ].join('\n')

  return { subject, html, text }
}
