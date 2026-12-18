// What the Greenhouse, Lever, Ashby, SmartRecruiters and Workable adapters share: one source per ATS that reads the board of
// every company on it in companies.json. A board that fails (renamed token, outage, bad JSON) is
// logged and skipped, so one company never fails the whole run.
import type { Company } from '../companies.js'
import { createHttpClient, isTransientError, type HttpClient } from '../http.js'
import type { NormalizedJobInput } from '../schema.js'
import type { Attribution, Source } from '../types.js'

// A posting together with the company whose board listed it
export interface BoardPosting<Posting> {
  company: Company
  posting: Posting
}

// One full run of the company boards a day at most (docs/data-sources.md). 20 hours rather than
// 24, so the 6-hourly schedule still picks them up once a day when GitHub starts a run late.
export const BOARD_MIN_HOURS_BETWEEN_RUNS = 20

export interface BoardSourceOptions {
  // Defaults to every company on this ATS in companies.json
  companies?: readonly Company[]
  // Injected by tests, which must never hit the network
  http?: HttpClient
  // How long to wait before asking again for the boards that answered 429 or a server error, for
  // the sources that retry them (`retryTransient`); tests pass 0
  retryCooldownMs?: number
}

interface BoardSourceDefinition<Posting> {
  id: string
  name: string
  attribution: Attribution
  priority: number
  companies: readonly Company[]
  http?: HttpClient
  // Once the other boards are read, ask again, one at a time, for the boards that failed in a way
  // that a later attempt may fix, after this many ms
  retryTransient?: { cooldownMs: number }
  // Every posting on one company's board
  fetchBoard (http: HttpClient, company: Company): Promise<Posting[]>
  // Whether CodeHired lists it: a tech role in the US or remote from the US
  keep (posting: Posting): boolean
  // For boards whose list leaves out the description (SmartRecruiters): the full posting, fetched
  // for the kept ones only. A posting whose details fail is skipped.
  fetchDetails? (http: HttpClient, company: Company, posting: Posting): Promise<Posting>
  normalize (raw: BoardPosting<Posting>): NormalizedJobInput
}

// What one board holds, without fetching any details: how `pnpm companies:check` tries a token
export interface BoardInspection {
  total: number
  kept: number
}

export interface BoardSource<Posting> extends Source<BoardPosting<Posting>> {
  inspectBoard (company: Company): Promise<BoardInspection>
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

export function createBoardSource<Posting> ({
  id,
  name,
  attribution,
  priority,
  companies,
  http = createHttpClient(),
  retryTransient,
  fetchBoard,
  keep,
  fetchDetails,
  normalize
}: BoardSourceDefinition<Posting>): BoardSource<Posting> {
  // The kept postings with their details. Every request is started at once; the HTTP client keeps
  // only a few in flight.
  async function withDetails (company: Company, postings: Posting[]) {
    if (!fetchDetails) return { postings, failed: 0 }
    const results = await Promise.allSettled(postings.map((posting) => fetchDetails(http, company, posting)))
    const detailed = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    return { postings: detailed, failed: results.length - detailed.length }
  }

  return {
    id,
    name,
    attribution,
    priority,
    listsOnlyOpenJobs: true,
    minHoursBetweenRuns: BOARD_MIN_HOURS_BETWEEN_RUNS,
    async * fetchJobs ({ logger, boards: tally }) {
      const readBoard = (company: Company) => fetchBoard(http, company)
        .then(async (postings) => ({ company, total: postings.length, ...await withDetails(company, postings.filter(keep)) }))
        .catch((error: unknown) => ({ company, error }))

      const skip = (company: Company, error: unknown, note = '') => {
        logger.warn(`[${id}] skipped ${company.name} (${company.token}): ${errorMessage(error)}${note}`)
        if (!tally) return
        tally.skipped++
        // A board that was down or rate limited was not read, which says nothing about its jobs
        if (isTransientError(error) || note) tally.unreadPrefixes.push(`${company.token}:`)
      }

      function * read (board: Exclude<Awaited<ReturnType<typeof readBoard>>, { error: unknown }>) {
        const failed = board.failed > 0 ? ` (${board.failed} more without details, skipped)` : ''
        logger.info(`[${id}] ${board.company.name}: kept ${board.postings.length} of ${board.total} postings${failed}`)
        for (const posting of board.postings) {
          yield { company: board.company, posting }
        }
      }

      // Every board is requested up front and the HTTP client keeps only a few in flight. Only the
      // kept postings stay in memory while earlier boards are being written.
      const requests = companies.map(readBoard)
      const again: Array<{ company: Company, error: unknown }> = []

      for (const pending of requests) {
        const board = await pending
        if (!('error' in board)) {
          yield * read(board)
        } else if (retryTransient && isTransientError(board.error)) {
          again.push(board)
        } else {
          skip(board.company, board.error)
        }
      }

      if (again.length === 0) return
      logger.info(`[${id}] asking again for ${again.length} boards in ${Math.round(retryTransient!.cooldownMs / 1000)}s`)
      if (retryTransient!.cooldownMs > 0) await wait(retryTransient!.cooldownMs)

      // One at a time. Two boards in a row that still fail mean the host is still blocking us:
      // the rest is left for the next run, not asked for again.
      let failedInARow = 0
      for (const { company, error: first } of again) {
        if (failedInARow >= 2) {
          skip(company, first, ' (not asked again: the host is still failing)')
          continue
        }
        if (tally) tally.retried++
        const board = await readBoard(company)
        if ('error' in board) {
          failedInARow++
          skip(company, board.error)
        } else {
          failedInARow = 0
          yield * read(board)
        }
      }
    },
    normalize,
    async inspectBoard (company) {
      const postings = await fetchBoard(http, company)
      return { total: postings.length, kept: postings.filter(keep).length }
    }
  }
}

// The token is part of the URL path
export const boardPath = (company: Company) => encodeURIComponent(company.token)

// Boards answer an object or an array; anything else means the API changed under us
export function expectArray<T> (value: unknown, what: string): T[] {
  if (!Array.isArray(value)) throw new Error(`unexpected response: ${what} is not a list`)
  return value as T[]
}
