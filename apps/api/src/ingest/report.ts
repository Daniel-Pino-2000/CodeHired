// What `pnpm ingest` prints, and the Markdown it writes to the GitHub Actions job summary
import type { DatabaseStats, SourceStats } from '../models/job.js'
import type { RunSummary } from './runner.js'
import type { NotDue } from './schedule.js'

export type { DatabaseStats, SourceStats }

export interface IngestReport {
  summaries: readonly RunSummary[]
  // Sources `--due` left out because they ran recently
  notDue: readonly NotDue[]
  // null for a dry run, which does not look at the totals
  database: DatabaseStats | null
  dryRun: boolean
  durationMs: number
}

// Turso's free plan: 5 GB of storage (also 500M rows read and 10M rows written a month)
export const FREE_STORAGE_BYTES = 5 * 1024 ** 3

const formatBytes = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MB`
const formatSeconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

// Only for sources made of boards, and only when something happened to one
const describeBoards = ({ boardsSkipped, boardsRetried }: RunSummary) =>
  boardsSkipped > 0 || boardsRetried > 0 ? `, boards skipped ${boardsSkipped}, retried ${boardsRetried}` : ''

export function formatSummaryLine (summary: RunSummary) {
  const counts = `fetched ${summary.fetched}, inserted ${summary.inserted}, updated ${summary.updated}, ` +
    `unchanged ${summary.unchanged}, skipped ${summary.failed}, closed ${summary.closed}`
  const outcome = summary.status === 'failed'
    ? ` FAILED: ${summary.error}`
    : summary.warnings.length > 0 ? ` WARNING (partial): ${summary.warnings.join('; ')}` : ''
  return `${summary.source}: ${counts}${describeBoards(summary)}${outcome}`
}

export function formatNotDueLine ({ source, dueAt }: NotDue) {
  return `${source.id}: not due (runs at most every ${source.minHoursBetweenRuns}h), next after ${dueAt}`
}

function describeDatabase (stats: DatabaseStats) {
  const size = stats.bytes === null ? 'size unknown' : `${formatBytes(stats.bytes)} of the ${formatBytes(FREE_STORAGE_BYTES)} free tier`
  // Deleting data leaves room inside the file, which does not shrink (#354)
  const reusable = stats.bytes !== null && stats.freeBytes ? ` (${formatBytes(stats.freeBytes)} of it empty, reused first)` : ''
  return `${stats.listed} jobs listed, ${stats.duplicates} duplicates, ${stats.closed} closed (${stats.total} rows), ${size}${reusable}`
}

// Early enough to act before the database is full: it grew 55 MB a day when this was set (#354)
const STORAGE_WARNING_SHARE = 0.7

export const isNearStorageLimit = (stats: DatabaseStats) => stats.bytes !== null && stats.bytes > FREE_STORAGE_BYTES * STORAGE_WARNING_SHARE

export function formatDatabaseLine (stats: DatabaseStats) {
  const line = `Database: ${describeDatabase(stats)}`
  return isNearStorageLimit(stats) ? `${line}\nWARNING: the database is above 70% of the free storage` : line
}

// One line per source with jobs: every source, not only the ones this run fetched
export function formatSourceLines (sources: readonly SourceStats[]) {
  return sources.map(({ source, listed, newToday, duplicates }) =>
    `  ${source}: ${listed} listed, ${newToday} new in 24h, ${duplicates} duplicates`)
}

// A table cell: pipes would end the cell and line breaks the row
const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ')

export function formatMarkdownReport ({ summaries, notDue, database, dryRun, durationMs }: IngestReport) {
  const lines = [`## Ingestion${dryRun ? ' (dry run, nothing written)' : ''}`, '']

  if (summaries.length > 0) {
    lines.push(
      '| Source | Status | Fetched | Inserted | Updated | Unchanged | Skipped | Closed |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |'
    )
    for (const s of summaries) {
      const status = s.status === 'failed'
        ? `❌ failed: ${cell(s.error ?? 'unknown error')}`
        : s.warnings.length > 0 ? `⚠️ partial: ${cell(s.warnings.join('; '))}` : '✅ succeeded'
      lines.push(`| \`${s.source}\` | ${status} | ${s.fetched} | ${s.inserted} | ${s.updated} | ${s.unchanged} | ${s.failed} | ${s.closed} |`)
    }
    for (const s of summaries) {
      if (s.boardsSkipped > 0 || s.boardsRetried > 0) {
        lines.push('', `\`${s.source}\`: ${s.boardsSkipped} boards skipped (their jobs stay open), ${s.boardsRetried} boards asked for a second time.`)
      }
    }
  } else {
    lines.push('No source was due, nothing fetched.')
  }

  if (notDue.length > 0) {
    lines.push('', '**Not due yet** (each source runs at most as often as its terms allow):', '')
    for (const { source, dueAt } of notDue) {
      lines.push(`- \`${source.id}\`: every ${source.minHoursBetweenRuns}h, next after ${dueAt}`)
    }
  }

  if (database) {
    lines.push('', `**Database:** ${describeDatabase(database)}`)
    if (isNearStorageLimit(database)) lines.push('', '> [!WARNING]', '> The database is above 70% of the free storage.')

    if (database.sources.length > 0) {
      lines.push(
        '',
        '**Jobs per source** (every source, not only the ones that ran; duplicates are open jobs hidden behind the same opening from a higher-priority source):',
        '',
        '| Source | Listed | New in 24h | Duplicates |',
        '| --- | ---: | ---: | ---: |'
      )
      for (const s of database.sources) {
        lines.push(`| \`${s.source}\` | ${s.listed} | ${s.newToday} | ${s.duplicates} |`)
      }
    }
  }

  lines.push('', `Done in ${formatSeconds(durationMs)}.`, '')
  return lines.join('\n')
}
