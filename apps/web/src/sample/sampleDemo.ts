import type { Level, ReviewedResume, Workplace } from '@codehired/shared/api'
import type { FitCheckResult, GapQuestion, Tailoring } from '../services/agent.ts'
import { structuredDraft, type ResumeDraft } from '../utils/resumeDraft.ts'
import { contactLines } from '../utils/tailorExport.ts'
import saved from './sample-demo.json'

// The sample demo (#230): what the agent did for a fictional resume and a real posting, saved
// ahead of time from one real run (`uv run sample-demo` in apps/agent, which writes
// sample-demo.json). The page shows it as it is: it never calls the agent or the model.

export interface SampleJob {
  // The CodeHired job; the posting may have closed since
  id: string
  title: string
  company: string
  location: string
  workplace: Workplace
  level: Level
  salaryMin: number | null
  salaryMax: number | null
  currency: string
  technologies: string[]
  postedAt: string | null
  // The original posting
  sourceUrl: string | null
}

export interface SampleDemo {
  model: string
  // Scheme, host and path of the model endpoint
  endpoint: string
  generatedAt: string
  // Requests sent to the model to make the sample
  modelRequests: number
  tokens: number
  // The tailoring evaluation's case the resume comes from (apps/agent/evals/tailoring.json)
  case: string
  resume: { text: string, reviewed: ReviewedResume }
  // The fictional candidate's profile, as the fit check read it
  profile: { skills: string[], levels: Level[], workplaces: Workplace[] }
  job: SampleJob
  fitCheck: FitCheckResult
  // The gap questions, with the sample answers (null: skipped)
  questions: GapQuestion[]
  tailoring: Tailoring
}

// The JSON's strings are wider than the unions above; sampleDemo.test.ts checks the shape
export const SAMPLE = saved as unknown as SampleDemo

// "Groq" for api.groq.com, else the endpoint's host
export function providerName (endpoint: string) {
  const host = endpoint.replace(/^[a-z]+:\/\//, '').split('/')[0] ?? ''
  return host === 'groq.com' || host.endsWith('.groq.com') ? 'Groq' : host
}

// The tailored resume as the result page builds it from a reviewed resume, from the saved files
export function sampleDraft (sample: SampleDemo = SAMPLE): ResumeDraft {
  const { resume } = sample.resume.reviewed
  return structuredDraft(resume, contactLines(sample.resume.text, resume.name), sample.tailoring.suggestions)
}
