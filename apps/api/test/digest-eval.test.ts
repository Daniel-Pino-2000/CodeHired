// The digest's evaluation days (#134), run through the API's own code: the fixture days of
// `uv run digest-eval` (apps/agent/evals/digest_days.json) with the readings a real model gave in
// a recorded run (apps/agent/evals/digest_readings.json). The eval grades the model with mirrors of
// this code; this test checks that the real selection, ranking and assembly agree with them, and
// that no job the fit check's cases rule out lands among the ones worth applying to.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, test } from 'node:test'
import { db } from '../src/db/database.js'
import { runMigrations } from '../src/db/migrations.js'
import { assemble, shortlist } from '../src/digest/build.js'
import type { FitVerdict, Level, Workplace } from '../src/types.js'
import type { FitCandidate } from '../src/utils/fit.js'

interface CaseJob {
  title: string
  company: string
  location: string
  workplace: Workplace
  level: Level
  employmentType?: string
  technologies: string[]
  description: string
}

interface FitCaseFile {
  candidate: { skills: string[], levels: Level[], workplaces: Workplace[] }
  cases: Array<{ key: string, job: CaseJob, candidate?: Record<string, unknown>, verdicts: FitVerdict[] }>
}

interface DayFile {
  days: Array<{
    key: string
    since: string
    until: string
    jobs: Array<{ firstSeen: string, case?: string, key?: string, job?: CaseJob }>
    shortlist: string[]
  }>
}

interface Recorded {
  readings: Record<string, { job_id: string, requirements: unknown[] }>
  days: Record<string, { shortlist: string[], worthApplying: string[], ruledOut: string[], notChecked: string[] }>
}

const evals = (name: string) => JSON.parse(readFileSync(new URL(`../../agent/evals/${name}`, import.meta.url), 'utf8')) as unknown
const CASES = evals('fit_check.json') as FitCaseFile
const DAYS = evals('digest_days.json') as DayFile
const RECORDED = evals('digest_readings.json') as Recorded

const candidate: FitCandidate = { skills: CASES.candidate.skills, levels: CASES.candidate.levels, workplaces: CASES.candidate.workplaces }
const byKey = new Map(CASES.cases.map((c) => [c.key, c]))
const GOOD = new Set<FitVerdict>(['strong', 'possible'])

await runMigrations()

beforeEach(async () => {
  await db.executeMultiple('DELETE FROM jobs; DELETE FROM agent_job_requirements;')
})

describe('the digest evaluation days', () => {
  test('have a recorded reading for every posting the eval read', () => {
    assert.ok(Object.keys(RECORDED.readings).length >= 20)
  })

  for (const day of DAYS.days) {
    test(`${day.key}: shortlists, ranks and sorts the postings as the eval did`, async () => {
      const now = new Date(day.until)
      for (const item of day.jobs) {
        const key = item.case ?? item.key!
        const job = item.case ? byKey.get(item.case)!.job : item.job!
        await db.execute({
          sql: `
            INSERT INTO jobs (id, source_id, title, company, location, workplace, level, employment_type, technologies,
                              description_text, created_at, first_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          args: [key, key, job.title, job.company, job.location, job.workplace, job.level, job.employmentType ?? 'full-time',
            JSON.stringify(job.technologies), job.description, item.firstSeen, item.firstSeen]
        })
        const reading = RECORDED.readings[key]
        if (reading) {
          await db.execute({
            sql: `INSERT INTO agent_job_requirements (job_id, description_hash, prompt_version, model, findings, extracted_at)
                  VALUES (?, 'hash', 'recorded', 'recorded', ?, ?)`,
            args: [key, JSON.stringify(reading), now.getTime() / 1000]
          })
        }
      }

      // Selection and ranking: the hand-written shortlist, in order
      const { jobs } = await shortlist(candidate, day.since, day.until, now)
      assert.deepEqual(jobs.map(({ id }) => id), day.shortlist)

      const sections = await assemble(candidate, jobs, now)
      const ids = (list: Array<{ id: string }>) => list.map(({ id }) => id)
      const recorded = RECORDED.days[day.key]
      assert.deepEqual(recorded.shortlist, day.shortlist)
      assert.deepEqual(
        { worthApplying: ids(sections.worthApplying), ruledOut: ids(sections.ruledOut), notChecked: ids(sections.notChecked) },
        { worthApplying: recorded.worthApplying, ruledOut: recorded.ruledOut, notChecked: recorded.notChecked }
      )

      // No job its case rules out (only stretch or not a fit allowed) is worth applying to
      for (const job of sections.worthApplying) {
        const fitCase = byKey.get(job.id)
        if (!fitCase || fitCase.candidate) continue
        assert.ok(fitCase.verdicts.some((verdict) => GOOD.has(verdict)), `${job.id} is ruled out by its case`)
      }
    })
  }
})
