import { EmailVerificationModel } from '../models/email-verification.js'
import { sendVerificationEmail, type VerificationMail } from './send.js'

export interface LaunchSummary {
  sent: number
  failed: number
  // Accounts still waiting for theirs
  left: number
}

// One verification email to each account in a grace period that was never sent one (#182), oldest
// first: at most `limit` this run, and none once the email budget is used up. A dry run only counts.
export async function sendLaunchEmails ({ mail, limit, dryRun = false, log = console.log, now = () => new Date() }: {
  mail: VerificationMail
  limit: number
  dryRun?: boolean
  log?: (line: string) => void
  now?: () => Date
}): Promise<LaunchSummary> {
  const waiting = await EmailVerificationModel.countLaunchRecipients()
  if (dryRun) return { sent: 0, failed: 0, left: waiting }

  const allowed = Math.min(limit, mail.budget ? await mail.budget.remaining() : limit)
  const recipients = await EmailVerificationModel.launchRecipients(allowed)
  let sent = 0
  let failed = 0
  for (const user of recipients) {
    try {
      if (await sendVerificationEmail(mail, user, now()) === 'limit') break
      sent++
    } catch (error) {
      failed++
      // The user's id and the provider's message: never the address
      log(`Verification email for user ${user.id} failed: ${(error as Error).message}`)
      // Gmail refused the refresh token: no other email can go out this run
      if ((error as { fatal?: boolean }).fatal) break
    }
  }
  return { sent, failed, left: waiting - sent }
}
