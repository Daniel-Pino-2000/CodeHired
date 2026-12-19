import type { Embedder } from '../embeddings/embedder.js'
import { scoreFit, type FitCandidate } from '../utils/fit.js'
import type { Level, MatchedJob, MatchesResponse, ResumeRanking, Workplace } from '../types.js'
import { EmbeddingModel, NEAREST_K } from './embedding.js'
import { toJob } from './job.js'
import { ProfileModel } from './profile.js'
import { RecommendationModel, type RankFilters } from './recommendation.js'
import { ResumeModel } from './resume.js'

// "Jobs that match your resume" (#233): the jobs whose vectors are nearest the resume's, alone or
// combined with the no-model fit score (#133) by reciprocal rank fusion.

// The usual constant of reciprocal rank fusion (Cormack et al., 2009): a job's score is the sum,
// over the rankings it is in, of 1 / (RRF_K + its position). Positions, not scores, are combined,
// so a cosine of 0.6 and a fit of 85/100 never have to be put on one scale.
export const RRF_K = 60

// The ranking /me/matches uses unless asked for the other. In the matching eval (docs/agent_eval.md,
// "Embeddings and semantic matching") combined tied with embedding alone (precision@10 0.71 both),
// and combined is the default only if it wins.
export const DEFAULT_RESUME_RANKING: ResumeRanking = 'embedding'

// Each list is ids, best first. Returns every id with its fused score.
export function reciprocalRankFusion (lists: ReadonlyArray<readonly string[]>, k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>()
  for (const list of lists) {
    list.forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1)))
  }
  return scores
}

// Ids in fused order: the higher score first, then the order of the first list, then the id
export function fuse (lists: ReadonlyArray<readonly string[]>, k = RRF_K): string[] {
  const scores = reciprocalRankFusion(lists, k)
  const firstPosition = new Map<string, number>()
  for (const list of lists) list.forEach((id, index) => { if (!firstPosition.has(id)) firstPosition.set(id, index) })
  return [...scores.keys()].sort((a, b) =>
    scores.get(b)! - scores.get(a)! ||
    firstPosition.get(a)! - firstPosition.get(b)! ||
    (a < b ? -1 : a > b ? 1 : 0))
}

export interface RankedByVector {
  // Ids, best first
  ids: string[]
  similarity: Map<string, number>
}

// Ranks the listed jobs that pass the filters for one vector:
// - `embedding`: nearest first, from the vector index (at most NEAREST_K);
// - `combined`: those jobs and every job the fit score ranks (they share a skill with the
//   profile), fused from two rankings: by similarity to the vector and by fit.
// With no skills in the profile there is no fit ranking, so `combined` is `embedding`.
export async function rankByVector (
  model: string,
  vector: Float32Array,
  candidate: FitCandidate | null,
  filters: RankFilters,
  ranking: ResumeRanking,
  now: Date = new Date()
): Promise<RankedByVector> {
  const near = await EmbeddingModel.nearestJobs(model, vector, filters, NEAREST_K, now)
  const similarity = new Map(near.map(({ id, similarity }) => [id, similarity]))
  const byVector = near.map(({ id }) => id)
  if (ranking === 'embedding' || !candidate || candidate.skills.length === 0) return { ids: byVector, similarity }

  const byFit = (await RecommendationModel.ranked(candidate, filters, now)).map(({ id }) => id)
  // The fit ranking's jobs the index did not return still get their exact similarity, so both
  // rankings cover the same jobs
  const missing = byFit.filter((id) => !similarity.has(id))
  for (const [id, value] of await EmbeddingModel.similarities(model, vector, missing)) similarity.set(id, value)
  const bySimilarity = [...similarity.keys()].sort((a, b) => similarity.get(b)! - similarity.get(a)! || (a < b ? -1 : 1))

  return { ids: fuse([bySimilarity, byFit]), similarity }
}

export class MatchModel {
  // The resume's vector, made now if it has none from this model or its text changed. Null when
  // there is no resume with text.
  static async resumeVector (userId: number, embedder: Embedder): Promise<Float32Array | null> {
    const resume = await ResumeModel.get(userId)
    if (!resume || resume.text.trim() === '') return null
    const stored = await EmbeddingModel.resumeVector(userId, embedder.model, resume.text)
    if (stored) return stored
    const vector = await embedder.embedLong(resume.text)
    await EmbeddingModel.saveResumeVector(userId, embedder.model, resume.text, vector)
    return vector
  }

  static async forUser (
    userId: number,
    embedder: Embedder | null,
    { limit, offset, ranking = DEFAULT_RESUME_RANKING, ...filters }: RankFilters & { limit: number, offset: number, ranking?: ResumeRanking },
    now: Date = new Date()
  ): Promise<MatchesResponse> {
    const empty = { data: [], total: 0, limit, offset, ranking }
    if (!embedder) {
      // Tell a missing resume apart even so: the page then asks for one
      const resume = await ResumeModel.get(userId)
      return { ...empty, resume: resume && resume.text.trim() !== '' ? 'unavailable' : 'missing' }
    }
    const vector = await MatchModel.resumeVector(userId, embedder)
    if (!vector) return { ...empty, resume: 'missing' }

    const profile = await ProfileModel.get(userId)
    const candidate: FitCandidate = { skills: profile.skills, levels: profile.desiredLevels, workplaces: profile.desiredWorkplaces }
    const { ids, similarity } = await rankByVector(embedder.model, vector, candidate, filters, ranking, now)

    const page = ids.slice(offset, offset + limit)
    const rows = await RecommendationModel.rows(page)
    const data = page.flatMap((id): MatchedJob[] => {
      const row = rows.get(id)
      if (!row) return []
      const job = toJob(row)
      const fit = scoreFit({
        title: job.title,
        technologies: job.technologies,
        level: job.level as Level,
        workplace: job.workplace as Workplace
      }, candidate)
      return [{ ...job, fit, similarity: Math.round(similarity.get(id)! * 1000) / 1000 }]
    })
    return { data, total: ids.length, limit, offset, ranking, resume: 'ready' }
  }
}
