import type { Company, DigestResponse, Job, JobDetail, MatchesResponse, Paginated, RecommendationsResponse, SourcesResponse } from '@codehired/shared/api'
import { companiesPath, companyPath, jobPath, jobsPath, matchesPath, recommendationsPath, SOURCES_PATH, todayPath } from '../services/api.ts'
import type { JobsQuery } from '../services/api.ts'
import { useEffect } from 'react'
import { signOutOn401 } from '../store/authStore.ts'
import { useFetch } from './useFetch.ts'

export function useJobs (filters: JobsQuery) {
  const { data, error, loading } = useFetch<Paginated<Job>>(jobsPath(filters))

  return {
    jobs: data?.data ?? [],
    total: data?.total ?? 0,
    error,
    loading
  }
}

// Listed jobs ranked by fit against the signed-in user's profile. `needsSkills` once the answer
// says the profile has no skills to rank by.
export function useRecommendations (filters: JobsQuery) {
  const { data, error, loading } = useFetch<RecommendationsResponse>(recommendationsPath(filters))

  // The session ended (#158): signed out, ProtectedRoute sends the page to the login page
  useEffect(() => {
    signOutOn401(error)
  }, [error])

  return {
    jobs: data?.data ?? [],
    total: data?.total ?? 0,
    needsSkills: data?.needsSkills ?? false,
    error,
    loading
  }
}

// Listed jobs ranked by the uploaded resume (#233). `resume` says whether there is one to rank by.
export function useMatches (filters: JobsQuery) {
  const { data, error, loading } = useFetch<MatchesResponse>(matchesPath(filters))

  useEffect(() => {
    signOutOn401(error)
  }, [error])

  return {
    jobs: data?.data ?? [],
    total: data?.total ?? 0,
    resume: data?.resume ?? null,
    error,
    loading
  }
}

export function useJob (id: string) {
  const { data, error, loading } = useFetch<JobDetail>(jobPath(id))
  return { job: data, error, loading }
}

// Companies with open jobs, the most open jobs first
export function useCompanies ({ limit }: { limit: number }) {
  const { data, error, loading } = useFetch<Paginated<Company>>(companiesPath({ limit }))
  return { companies: data?.data ?? [], total: data?.total ?? 0, error, loading }
}

export function useCompany (slug: string) {
  const { data, error, loading } = useFetch<Company>(companyPath(slug))
  return { company: data, error, loading }
}

// Every data source and when the jobs were last refreshed (`updatedAt`)
export function useSources () {
  const { data, error, loading } = useFetch<SourcesResponse>(SOURCES_PATH)

  return {
    sources: data?.data ?? [],
    updatedAt: data?.updatedAt ?? null,
    error,
    loading
  }
}

// GET /me/today: the digest of the new jobs first seen in the last day (or week)
export function useToday (days: 1 | 7) {
  const { data, error, loading } = useFetch<DigestResponse>(todayPath(days))

  useEffect(() => {
    signOutOn401(error)
  }, [error])

  return { digest: data, error, loading }
}
