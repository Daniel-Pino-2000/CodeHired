// The API's contract: what its routes answer with, shared by the API (which builds these) and the
// web app (which reads them), so a change on one side that the other doesn't follow fails to
// compile. Types only: the lists of allowed values live in apps/api/src/types.ts, which checks
// that each list names every member of its type here.

export type Level = 'intern' | 'junior' | 'mid' | 'senior' | 'staff' | 'lead'
export type Workplace = 'remote' | 'hybrid' | 'onsite'
// What a candidate chose to say about working in the US (#358)
export type WorkAuthorization = 'us_citizen' | 'permanent_resident' | 'other_authorization' | 'needs_sponsorship'
export type EmploymentType = 'full-time' | 'part-time' | 'contract' | 'internship'
// GET /jobs `postedWithin`
export type PostedWithin = '24h' | '3d' | '7d' | '30d'
// GET /jobs `sort`. `relevance` ranks text search results; without `text` it is `newest`
export type JobSort = 'newest' | 'salary_desc' | 'relevance'
// GET /jobs `mode` (#233): words that must appear (keyword, FTS5), or meaning (semantic: the
// jobs whose embeddings are nearest the text's)
export type SearchMode = 'keyword' | 'semantic'
// GET /me/matches `ranking` (#233): by similarity to the resume alone, or that combined with the fit score
export type ResumeRanking = 'combined' | 'embedding'
export type UserRole = 'candidate' | 'employer'
// Where an application stands, from "thinking about it" to how it ended
export type ApplicationStatus = 'saved' | 'applied' | 'interviewing' | 'offer' | 'rejected' | 'withdrawn'

export interface Job {
  id: string
  title: string
  company: string
  location: string
  workplace: Workplace
  level: Level
  employmentType: EmploymentType
  salaryMin: number | null
  salaryMax: number | null
  // Null when the source gave the salary, or there is none. Otherwise CodeHired read it in the
  // description, as a yearly or an hourly range; the two numbers are yearly either way (2,080 hours)
  salaryReadAs: 'year' | 'hour' | null
  currency: string
  technologies: string[]
  description: string
  // True when the source only gave a snippet: the full description is on the original posting
  descriptionIsSnippet: boolean
  // False when the source never says that a job closed (Adzuna, Jooble, JSearch): an older one may
  // be gone although it is still listed
  reportsClosing: boolean
  // When the job was posted, or when CodeHired first saw it if the source has no date
  createdAt: string
  // The posting date the source gave, when it gave one
  postedAt: string | null
  // The application deadline the source gave (USAJobs), when it gave one
  closesAt: string | null
  // Where the job was found, with a link to the original posting; null for jobs created here.
  // Showing it is what the sources' terms ask for (docs/data-sources.md).
  source: JobSource | null
  // The company's page on CodeHired. `company` stays the name as the posting wrote it; this is
  // the company it was matched to ("Acme, Inc." → Acme). Null until the job is linked.
  companyProfile: CompanyRef | null
}

export interface CompanyRef {
  id: number
  name: string
  // /companies/{slug}
  slug: string
  logoUrl: string | null
}

// GET /companies and GET /companies/:slug
export interface Company extends CompanyRef {
  website: string | null
  // The ATS CodeHired reads the company's own board on ('greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable'), if any
  ats: string | null
  // Listed jobs, counted like GET /jobs counts them
  openJobs: number
}

// One place a job is posted
export interface JobSource {
  // `jobs.source`, e.g. 'greenhouse'
  id: string
  // Who to credit: "Greenhouse", "Remote OK"
  name: string
  // The site that published the job, when the source collects it from others (JSearch → "LinkedIn")
  publisher: string | null
  // The original posting, where candidates read the full job and apply
  url: string
  // A label the source's terms require next to each of its jobs, linked to the source
  credit: SourceCreditLabel | null
}

export interface SourceCreditLabel {
  text: string
  url: string
}

// GET /jobs/:id adds the formatted description and the other places the same opening was found
export interface JobDetail extends Job {
  // The source's description as sanitized HTML (paragraphs, lists, headings, emphasis, links),
  // safe to insert into the page as is. Null when the source gave plain text only: use `description`
  descriptionHtml: string | null
  alsoPostedOn: JobSource[]
  // The source shares only the first few hundred characters: too little for a full fit check, so the
  // user can paste the rest (PUT /me/postings/:jobId, #359)
  previewOnly: boolean
}

// The full posting the user pasted for a job with only a preview (#359). Nobody else ever gets it
export interface PastedPosting {
  text: string
  updatedAt: string
}

// GET and PUT /me/postings/:jobId; null when the user pasted none
export interface PastedPostingResponse {
  posting: PastedPosting | null
}

// GET /sources: every data source and when its jobs were last refreshed
export interface SourceSummary {
  id: string
  name: string
  url: string
  termsUrl: string | null
  // When the last successful ingestion run of this source finished
  updatedAt: string | null
}

export interface SourcesResponse {
  // The latest successful run of any source
  updatedAt: string | null
  data: SourceSummary[]
}

// A signed-in user, as the auth routes return it. The password hash never leaves the model.
export interface User {
  id: number
  email: string
  name: string
  role: UserRole
  createdAt: string
  // Whether the user opened the link we emailed them (#182)
  emailVerified: boolean
  // Until then an unverified account keeps job alerts, the digest and the AI features: accounts
  // made before verification existed got 14 days. Null when there is no such grace period.
  verifyBy: string | null
  // True when job alerts, the digest and the AI features are paused until the email is verified.
  // The agent reads it from GET /auth/me before any model call.
  verificationRequired: boolean
}

// POST /auth/register and POST /auth/login
export interface AuthResponse {
  user: User
}

// GET /auth/me: `user` is null when nobody is signed in (no cookie, or one that no longer holds a
// valid session)
export interface MeResponse {
  user: User | null
}

// POST /auth/verify-email: the token from the emailed link
export interface VerifyEmailRequest {
  token: string
}

// DELETE /me: deletes the account and all its data once the password is typed again
export interface DeleteAccountRequest {
  password: string
}

// GET /me/saved-jobs: a job the signed-in user saved
export interface SavedJob extends Job {
  savedAt: string
  // False once the job closed or its application deadline passed. Saved jobs stay listed until
  // ingestion deletes the job (60 days after it closed).
  open: boolean
}

// /me/applications: an application the signed-in user tracks, to a CodeHired job or to a job
// found elsewhere and added by hand
export interface Application {
  id: number
  // The CodeHired job, or null for a manual entry (and once ingestion deleted the job)
  jobId: string | null
  company: string
  title: string
  // The posting, where they applied
  url: string | null
  // Where they applied: "LinkedIn", "Greenhouse", "Company site"...
  source: string | null
  status: ApplicationStatus
  notes: string
  // Calendar dates, YYYY-MM-DD
  appliedAt: string | null
  followUpAt: string | null
  // Whether the CodeHired job is still open; null for a manual entry
  open: boolean | null
  createdAt: string
  updatedAt: string
}

// GET /jobs and GET /companies: one page of the results
export interface Paginated<T> {
  data: T[]
  total: number
  limit: number
  offset: number
}

// How a job compares to what the profile wants: 'unknown' when the profile names none (any)
export type FitMatch = 'match' | 'close' | 'mismatch' | 'unknown'

// A job's fit score against the signed-in user's profile, by the agent's fixed rule (no model):
// skills 70, level 20, workplace 10, capped at 50 when the level is two or more steps away
export interface JobFit {
  // 0-100, or null when the job lists no technologies to compare
  score: number | null
  // The job's technologies the profile lists, and the ones it doesn't
  matchedSkills: string[]
  missingSkills: string[]
  levelMatch: FitMatch
  workplaceMatch: FitMatch
  // "70/100: 2 of 3 technologies match; the job is mid, they want junior."
  reason: string
}

export interface RecommendedJob extends Job {
  fit: JobFit
}

// GET /me/recommendations: listed jobs that use any of the profile's skills, best fit first.
// `needsSkills` is true (and the list empty) while the profile has no skills to rank by.
export interface RecommendationsResponse extends Paginated<RecommendedJob> {
  needsSkills: boolean
}

// GET /me/matches (#233): listed jobs ranked by how close their text is to the uploaded resume's
// (sentence embeddings), alone or combined with the fit score. `similarity` is the cosine
// similarity of the two vectors, -1 to 1.
export interface MatchedJob extends RecommendedJob {
  similarity: number
}

// `resume`: 'missing' while there is no uploaded resume with text (the list is empty),
// 'unavailable' when the embedding model isn't running on this server
export interface MatchesResponse extends Paginated<MatchedJob> {
  resume: 'ready' | 'missing' | 'unavailable'
  ranking: ResumeRanking
}

// GET /jobs?mode=semantic: each job also has its similarity to the query
// Search by meaning (#233). `similarity` is the cosine to the text, or null for a keyword match
// that has no vector yet (ingested since the last `pnpm embed`)
export interface SemanticSearchResponse extends Paginated<Job & { similarity: number | null }> {
  mode: 'semantic'
}

// The fit check's verdict (#132): the fit score's band, capped by quoted requirements the profile fails
export type FitVerdict = 'strong' | 'possible' | 'stretch' | 'not_a_fit'

// A requirement the agent quoted from a posting's description (#151)
export interface QuotedRequirement {
  // 'work_authorization', 'clearance', 'location', 'office_days', 'experience', 'required_skill'...
  category: string
  // "No visa sponsorship"
  requirement: string
  // The sentence, exactly as the description has it
  quote: string
}

// A new job in the daily digest (#134)
export interface DigestJob extends Job {
  // Once the agent has read the posting, without the skills it accepts another of the user's for, as
  // in the fit check (#357): it can be higher than the job lists' score, which counts them all
  fit: JobFit
  // Null while the agent hasn't read the posting yet
  verdict: FitVerdict | null
  // Why it's here, in one line
  why: string
  // "Looks good, but...": the quoted requirement that rules the profile out
  ruledOutBy: QuotedRequirement | null
  // Required, and the profile can't tell (citizenship, clearance, a language): to check first
  toCheck: QuotedRequirement[]
}

// A save the digest suggests (#134): a pending action the user confirms with
// POST /agent/actions/:id/confirm (the chat's own confirm), or turns down with
// DELETE /me/digest/saves/:id. Nothing is saved until they confirm.
export interface DigestSave {
  id: string
  jobId: string
  title: string
  company: string
  // What confirming does, e.g. 'Save "Backend Engineer" at Acme as saved'
  summary: string
  expiresAt: string
}

// GET /me/today: the new jobs first seen in (since, until] that use the profile's skills (and,
// when the user has saved searches, match one of them), in the digest's sections. `needsSkills`
// is true (and every list empty) while the profile has no skills.
export interface DigestResponse {
  since: string
  until: string
  needsSkills: boolean
  // The user's saved searches (#22) the new jobs were narrowed by; 0: the skills alone
  savedSearches: number
  // New jobs that use the profile's skills (and match a saved search), before any were left out
  total: number
  // Read by the agent, a strong or possible fit, and no quoted requirement rules the profile out
  worthApplying: DigestJob[]
  // A good fit score, ruled out by a quoted requirement
  ruledOut: DigestJob[]
  // Good fit scores whose posting the agent hasn't read yet
  notChecked: DigestJob[]
  // Saves the digest suggested and the user hasn't confirmed or turned down yet
  toConfirm: DigestSave[]
}

// How often the digest email arrives; 'off' (the default) sends nothing
export type DigestFrequency = 'daily' | 'weekly' | 'off'

// GET and PUT /me/digest
export interface DigestSettings {
  frequency: DigestFrequency
}

// How often a saved search's alert email may arrive
export type AlertFrequency = 'daily' | 'weekly'

// /me/saved-searches: a search the user gets emailed about when new jobs match it (#22)
export interface SavedSearch {
  id: number
  // GET /jobs filters as the search page's URL holds them: `{ technology: 'react,node' }`
  filters: Record<string, string>
  frequency: AlertFrequency
  createdAt: string
  // Jobs first seen after this are the ones the next email lists
  lastCheckedAt: string
}

// GET /me/saved-jobs and GET /me/applications: the whole list
export interface ListResponse<T> {
  data: T[]
  total: number
}

// /me/profile: what a candidate tells employers and "Jobs for you" about themselves. Every field
// is optional; a user who never saved one gets the empty profile, with `updatedAt` null.
export interface Profile {
  headline: string | null
  location: string | null
  bio: string
  // Technology slugs (packages/shared/technologies.json), in the order the candidate listed them
  skills: string[]
  // Skills the dictionary doesn't have, as the candidate typed them (#181): shown on the profile,
  // never used to match jobs. Together with `skills`, at most 20.
  otherSkills: string[]
  yearsOfExperience: number | null
  // Null unless the candidate chose to say (#358). Sensitive: only their own fit checks and digest
  // compare it, in code; never sent to an AI model, logged or guessed
  workAuthorization: WorkAuthorization | null
  // The levels and workplaces they'd take, in the order GET /jobs lists them; empty for any
  desiredLevels: Level[]
  desiredWorkplaces: Workplace[]
  links: ProfileLinks
  // A link to their resume (Google Drive, Dropbox, a personal site)
  resumeUrl: string | null
  updatedAt: string | null
}

export interface ProfileLinks {
  github: string | null
  linkedin: string | null
  portfolio: string | null
}

export type ResumeContentType =
  | 'application/pdf'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

// An uploaded resume file (#114). Private: only its owner downloads it, through GET /me/resume/file.
export interface ResumeFile {
  fileName: string
  contentType: ResumeContentType
  sizeBytes: number
  uploadedAt: string
  // False when no text could be read from it (a scanned PDF): the agent can't score fit from it
  hasText: boolean
  // Technologies its text mentions that the saved profile's skills don't list yet
  suggestedSkills: string[]
  // When the user last confirmed how this file reads as a structured resume (#135); null until
  // they review it, and again after a new upload
  reviewedAt: string | null
  // "Austin, TX" from the contact lines of a reviewed resume, while the profile has no location
  // (#358). Only a suggestion: it is saved when the user adds it to their profile
  suggestedLocation: string | null
}

// GET /me/resume. `uploadsEnabled` is false until file storage is set up: the link still works.
export interface ResumeStatus {
  uploadsEnabled: boolean
  // The largest file accepted, in bytes
  maxSizeBytes: number
  file: ResumeFile | null
}

// GET /me/resume/text: what the agent scores fit from, and a structured-resume step can parse
export interface ResumeText {
  fileName: string
  uploadedAt: string
  // Plain text, paragraphs on their own lines, capped at a length a resume never reaches
  text: string
  truncated: boolean
}

// One answer to the agent's gap questions (#135), kept as a fact the user added to their resume.
// `topic` is a technology slug (`kubernetes`) or `req-<hash>` for another requirement.
export interface ResumeFact {
  topic: string
  question: string
  answer: string
  updatedAt: string
}

// GET /me/resume/facts
export interface ResumeFacts {
  facts: ResumeFact[]
}

// The resume as structured data (#135): the agent reads the uploaded file into it, the user
// reviews and corrects it, and tailoring builds on it. Keys are one word, so the agent (snake_case)
// sends the same object. An empty string means "not stated".
export interface ResumeItem {
  // Unique in the resume (`b12`): tailored lines cite it
  id: string
  text: string
  // In a section: the title line of the items below it (a project's name and tools), downloaded as
  // a heading and not as a bullet
  title?: boolean
}

export interface ResumeRole {
  id: string
  title: string
  company: string
  location: string
  // As the resume writes them: "Jan 2020", "2021", "Present"
  start: string
  end: string
  bullets: ResumeItem[]
}

export interface ResumeEducation {
  id: string
  school: string
  degree: string
  start: string
  end: string
  details: ResumeItem[]
}

// Anything else: projects, certifications, awards, languages...
export interface ResumeSection {
  id: string
  heading: string
  items: ResumeItem[]
}

export interface StructuredResume {
  name: string
  headline: string
  summary: ResumeItem[]
  experience: ResumeRole[]
  education: ResumeEducation[]
  skills: string[]
  sections: ResumeSection[]
  // Every part once, in the order the file has them (#331): `summary`, `experience`, `education`,
  // `skills` and each section's id. Absent in a resume saved before that: those four, then `sections`
  order?: string[]
}

// GET and PUT /me/resume/structured: the structure the user confirmed for their uploaded file.
// A PUT sends `uploadedAt` of the file it was read from, and is refused once that file is replaced.
export interface ReviewedResume {
  resume: StructuredResume
  uploadedAt: string
  reviewedAt: string
}

// Every error answer. A 400 adds the field errors (`{ email: ['Invalid email address'] }`); the
// profile names nested fields by path (`links.github`).
export interface ApiErrorBody {
  error: string
  details?: Record<string, string[]>
  // For errors the web app answers differently: `email_unverified` (verify first), and
  // `token_expired` or `token_invalid` from POST /auth/verify-email; `ai_paused` from the agent
  // while the AI features are paused (#220)
  code?: ApiErrorCode
}

export type ApiErrorCode = 'email_unverified' | 'token_expired' | 'token_invalid' | 'ai_paused'

// GET /admin/ai (#232): the agent's model calls over the last `days` UTC days, from the
// anonymous call rows. Admins only (ADMIN_USER_IDS); 404 for anyone else.
export type ModelCallOutcome = 'ok' | 'rate-limited' | 'daily-limit' | 'error' | 'paused'

export interface ModelCallFeatureDay {
  day: string
  feature: string
  calls: number
  outcomes: Record<ModelCallOutcome, number>
  inputTokens: number
  outputTokens: number
}

export interface ModelCallFeature {
  feature: string
  calls: number
  // Shares of all the feature's calls, 0 to 1; rate limits count per-minute and daily ones
  errorShare: number
  rateLimitShare: number
  // Of the calls that answered, in milliseconds (429 waits included); null without any
  p50Ms: number | null
  p95Ms: number | null
}

// The calls the provider counted as requests (not paused, not refused with a 429), and their tokens
export interface ModelCallTokenDay {
  day: string
  tokens: number
  calls: number
}

// Tailoring and strengthening: lines the checks removed, summed over the day's documents
export interface ModelCallRemovalDay {
  day: string
  feature: string
  promptVersion: string
  documents: number
  claimsRemoved: number
  verifierRemoved: number
}

// How users treat the suggestions (#234), from the anonymous feedback rows: per day, feature,
// prompt version and part, how many were kept, edited, rejected or (the letter) written again
export type FeedbackPart = 'replace' | 'add' | 'skills' | 'paragraph' | 'letter'

export interface FeedbackOutcomeDay {
  day: string
  feature: string
  promptVersion: string
  part: FeedbackPart
  kept: number
  edited: number
  rejected: number
  regenerated: number
  // Characters changed, summed over the edited ones
  editDistance: number
}

export type FeedbackReason = 'invented' | 'generic' | 'tone'

// Thumbs on whole results (tailoring, strengthening, fit checks), with the thumbs-down reasons
export interface FeedbackRatingDay {
  day: string
  feature: string
  promptVersion: string
  up: number
  down: number
  reasons: Record<FeedbackReason, number>
}

export interface FeedbackStats {
  outcomes: FeedbackOutcomeDay[]
  ratings: FeedbackRatingDay[]
}

export interface ModelCallStats {
  since: string
  days: number
  totalCalls: number
  perDay: ModelCallFeatureDay[]
  features: ModelCallFeature[]
  tokensPerDay: ModelCallTokenDay[]
  removals: ModelCallRemovalDay[]
  feedback: FeedbackStats
  // The same count over the last 24 hours, the window Groq's free plan counts in (#261)
  last24Hours: { calls: number, tokens: number }
  // The model provider's requests in any 24 hours (AI_MODEL_REQUESTS_PER_DAY, Groq's free plan: 100)
  modelRequestsPerDay: number
  // The site's own token budget per UTC day (AGENT_DAILY_TOKEN_BUDGET), which the agent enforces
  siteTokensPerDay: number
}
