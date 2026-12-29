// The digest job (#134), run after each scheduled ingestion in two steps, with the agent's reading
// step in between (`uv run digest-read`, apps/agent/codehired_agent/digest_reader.py):
//
// 1. `prepareDigests`: every subscriber whose digest is due gets today's row in `digests`, with
//    the shortlist of new jobs that use their skills, best fit first. One row per user and UTC day,
//    so a rerun never makes a second one.
// 2. The agent reads the shortlisted postings nobody has read yet, once per job for every user,
//    within the day's model budget (#127); what it can't read today waits for tomorrow.
// 3. `sendDigests`: each of today's pending rows is checked against the stored readings and
//    emailed, within the email quota the alerts use. Only a sent (or empty) digest moves the
//    user's cursor, so a digest that can't go out today is covered by tomorrow's. The jobs worth
//    applying to become suggested saves: pending actions the user confirms in CodeHired, as the
//    chat's are (models/digest-save.ts). Nothing is saved without them.
import type { Mailer } from '../alerts/mailer.js'
import type { CallBudget } from '../ingest/budget.js'
import { DigestModel, utcDay } from '../models/digest.js'
import { DigestSaveModel } from '../models/digest-save.js'
import { ProfileModel } from '../models/profile.js'
import { RecommendationModel } from '../models/recommendation.js'
import { educationOf } from '../models/resume.js'
import { toIsoSeconds } from '../utils/dates.js'
import type { FitCandidate } from '../utils/fit.js'
import { assemble, isEmpty, searchFilters, shortlist } from './build.js'
import { renderDigestEmail } from './email.js'

const DAY_MS = 24 * 60 * 60 * 1000
// However long a subscriber went without a digest, it lists at most a week of new jobs
const MAX_LOOKBACK_DAYS = 7

async function candidateOf (userId: number): Promise<FitCandidate> {
  const profile = await ProfileModel.get(userId)
  return {
    skills: profile.skills,
    levels: profile.desiredLevels,
    workplaces: profile.desiredWorkplaces,
    location: profile.location,
    yearsOfExperience: profile.yearsOfExperience,
    otherSkills: profile.otherSkills
  }
}

export interface PrepareSummary {
  due: number
  // Rows made, with a shortlist for the agent to read
  pending: number
  // Due, with no new job for their skills (or no skills): checked, nothing to send
  empty: number
}

export async function prepareDigests ({ now = new Date(), dryRun = false, log = () => {} }: { now?: Date, dryRun?: boolean, log?: (line: string) => void } = {}): Promise<PrepareSummary> {
  const until = toIsoSeconds(now)
  const day = utcDay(now)
  const oldest = toIsoSeconds(new Date(now.getTime() - MAX_LOOKBACK_DAYS * DAY_MS))
  const due = await DigestModel.due(now)
  const summary: PrepareSummary = { due: due.length, pending: 0, empty: 0 }

  for (const subscription of due) {
    const since = subscription.lastSentAt > oldest ? subscription.lastSentAt : oldest
    const candidate = await candidateOf(subscription.userId)
    const { jobs, total } = candidate.skills.length > 0
      ? await shortlist(candidate, since, until, now, await searchFilters(subscription.userId))
      : { jobs: [], total: 0 }
    const jobIds = jobs.map(({ id }) => id)

    if (dryRun) {
      log(`digest for user ${subscription.userId}: ${total} new jobs, ${jobIds.length} shortlisted (dry run)`)
      if (jobIds.length > 0) summary.pending++
      else summary.empty++
      continue
    }
    const id = await DigestModel.create({ userId: subscription.userId, day, since, until, jobIds, total })
    // Made by a run moments ago: that run handles it
    if (id === null) continue
    if (jobIds.length === 0) {
      await DigestModel.finish(id, subscription.userId, until, 'empty', now)
      summary.empty++
    } else {
      summary.pending++
      log(`digest for user ${subscription.userId}: ${jobIds.length} of ${total} new jobs shortlisted`)
    }
  }
  return summary
}

export interface SendOptions {
  mailer: Mailer
  // `https://codehired.example`, no trailing slash: where the links in the emails point
  siteUrl: string
  // One call per email sent: the same quota as the job alerts
  budget: CallBudget
  now?: Date
  log?: (line: string) => void
}

export interface SendSummary {
  // Pending digests of an earlier day, never sent: tomorrow's covers their jobs
  expired: number
  sent: number
  // Nothing left worth an email (the shortlisted jobs closed, or none is a good fit)
  empty: number
  failed: number
  // Left for the next run: the email quota ran out, or the mailer can't send
  deferred: number
}

export function digestUrls (siteUrl: string, unsubscribeToken: string) {
  const token = encodeURIComponent(unsubscribeToken)
  return {
    // The web page asks before unsubscribing; the header link is the one-click POST (RFC 8058)
    unsubscribeUrl: `${siteUrl}/unsubscribe?digest=${token}`,
    oneClickUrl: `${siteUrl}/api/digest/unsubscribe?token=${token}`
  }
}

export async function sendDigests ({ mailer, siteUrl, budget, now = new Date(), log = () => {} }: SendOptions): Promise<SendSummary> {
  const day = utcDay(now)
  const expired = await DigestModel.expireBefore(day)
  if (expired > 0) log(`${expired} digests of earlier days were never sent: the next ones cover their jobs`)
  const pending = await DigestModel.pending(day)
  const summary: SendSummary = { expired, sent: 0, empty: 0, failed: 0, deferred: 0 }
  const left = () => pending.length - summary.sent - summary.empty - summary.failed

  for (const digest of pending) {
    const candidate = await candidateOf(digest.userId)
    // The shortlist, scored again: a job that closed since is left out
    const { data } = await RecommendationModel.rank(candidate, {}, digest.jobIds.length, 0, now, { ids: digest.jobIds })
    const sections = await assemble(candidate, data, now, await educationOf(digest.userId))
    if (candidate.skills.length === 0 || isEmpty(sections)) {
      await DigestModel.finish(digest.id, digest.userId, digest.until, 'empty', now)
      summary.empty++
      continue
    }
    if (!(await budget.take())) {
      summary.deferred = left()
      log(`Email quota reached: ${summary.deferred} digests left for the next run`)
      break
    }

    // Suggested once per job: a rerun after a failed send, or a later digest listing the job
    // again, finds the pending save and makes no other
    await DigestSaveModel.suggest(digest.userId, sections.worthApplying, now)
    const worthIds = new Set(sections.worthApplying.map(({ id }) => id))
    const toConfirm = (await DigestSaveModel.pending(digest.userId, now)).filter(({ jobId }) => worthIds.has(jobId))

    const { unsubscribeUrl, oneClickUrl } = digestUrls(siteUrl, digest.unsubscribeToken)
    const email = renderDigestEmail({ name: digest.name, digest: { ...sections, total: digest.total, toConfirm }, siteUrl, unsubscribeUrl })
    try {
      await mailer.send({
        to: digest.email,
        ...email,
        headers: {
          'List-Unsubscribe': `<${oneClickUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
        }
      })
      await DigestModel.finish(digest.id, digest.userId, digest.until, 'sent', now)
      summary.sent++
      log(`digest ${digest.id}: sent, ${sections.worthApplying.length} worth applying, ${sections.ruledOut.length} ruled out, ${sections.notChecked.length} not checked`)
    } catch (error) {
      // Stays pending: the next run today tries again
      summary.failed++
      log(`digest ${digest.id}: failed, ${(error as Error).message}`)
      if ((error as { fatal?: boolean }).fatal) {
        summary.deferred = left()
        if (summary.deferred > 0) log(`Stopped: ${summary.deferred} digests left for the next run`)
        break
      }
    }
  }
  return summary
}
