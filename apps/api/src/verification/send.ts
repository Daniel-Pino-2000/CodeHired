import { chooseMailer, createOutboxMailer, type Mailer } from '../alerts/mailer.js'
import { CONFIG } from '../config.js'
import { type CallBudget, createCallBudget } from '../ingest/budget.js'
import { EmailVerificationModel } from '../models/email-verification.js'
import { renderVerificationEmail, verificationLink } from './email.js'

// How the API sends verification emails (#182): CodeHired's own sender (CLAUDE.md: never another
// app's), the web app's address for the link, and the daily and monthly email budget it shares
// with the job alerts and digests. Null budget: nothing to count (the development outbox, tests).
export interface VerificationMail {
  mailer: Mailer
  siteUrl: string
  budget: CallBudget | null
}

const DEVELOPMENT_SITE_URL = 'http://localhost:5173'

// The outbox folder when MAIL_OUTBOX_DIR is set (development and the end-to-end tests: never in
// production), else Gmail or Resend once they and SITE_URL are set, else null: the server can't
// send the link, and new accounts get a grace period instead of being held back.
export function verificationMailFromConfig (): VerificationMail | null {
  const { SITE_URL, DAILY_LIMIT, MONTHLY_LIMIT } = CONFIG.ALERTS
  if (CONFIG.MAIL_OUTBOX_DIR) {
    return { mailer: createOutboxMailer(CONFIG.MAIL_OUTBOX_DIR), siteUrl: SITE_URL ?? DEVELOPMENT_SITE_URL, budget: null }
  }
  const choice = chooseMailer(CONFIG.ALERTS)
  if (!choice.provider || !SITE_URL) return null
  return {
    mailer: choice.mailer,
    siteUrl: SITE_URL,
    // Counted under the provider's name, like the alerts and digests, so they all share one limit
    budget: createCallBudget(choice.provider, { day: DAILY_LIMIT, month: MONTHLY_LIMIT })
  }
}

export type SendResult = 'sent' | 'limit'

// Emails the user a new link, replacing their earlier ones. 'limit' when today's (or this
// month's) email budget is used up, with nothing sent. A provider error is thrown; its message
// never holds the address or the token.
export async function sendVerificationEmail (
  { mailer, siteUrl, budget }: VerificationMail,
  user: { id: number, email: string, name: string, verifyBy?: string | null },
  now = new Date()
): Promise<SendResult> {
  if (budget && !(await budget.take())) return 'limit'
  const token = await EmailVerificationModel.issue(user.id, now)
  const { subject, html, text } = renderVerificationEmail({ name: user.name, link: verificationLink(siteUrl, token), verifyBy: user.verifyBy })
  await mailer.send({ to: user.email, subject, html, text })
  await EmailVerificationModel.markSent(user.id, now)
  return 'sent'
}
