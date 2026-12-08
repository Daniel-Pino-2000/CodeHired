import type { SourceSummary } from '@codehired/shared/api'
import { LIST_FILTER_KEYS, MAIN_FILTER_KEYS, MIN_SALARIES, MORE_FILTER_KEYS, POSTED_WITHIN, US_STATES } from '../config.ts'
import type { FilterKey, Option, SearchFilterValues } from '../config.ts'
import { splitList } from './filterList.ts'
import { employmentTypeLabel, levelLabel, technologyLabel, workplaceLabel } from './format.ts'

export const FILTER_KEYS: readonly FilterKey[] = [...MAIN_FILTER_KEYS, ...MORE_FILTER_KEYS]

const optionLabel = (options: Option[], value: string) => options.find((option) => option.value === value)?.label ?? value

// How each filter reads on its chip, in the order the chips are shown
const FILTER_LABELS: Record<FilterKey, (value: string, sources: readonly SourceSummary[]) => string> = {
  text: (value) => `“${value}”`,
  technology: technologyLabel,
  level: levelLabel,
  workplace: workplaceLabel,
  postedWithin: (value) => optionLabel(POSTED_WITHIN, value),
  state: (value) => optionLabel(US_STATES, value),
  employmentType: employmentTypeLabel,
  minSalary: (value) => optionLabel(MIN_SALARIES, value),
  source: (value, sources) => sources.find((source) => source.id === value)?.name ?? value,
  hasSalary: () => 'Salary shown'
}

export interface FilterChip {
  key: FilterKey
  // Set for a filter with several values (see LIST_FILTER_KEYS): this chip is that one value
  value?: string
  label: string
}

// The filters in use, one chip per value. Unknown keys (from an old link) are left out.
export function filterChips (filters: Partial<Record<string, string>>, sources: readonly SourceSummary[] = []): FilterChip[] {
  return (Object.keys(FILTER_LABELS) as FilterKey[]).flatMap((key) => {
    const raw = filters[key]
    if (!raw) return []
    const values = LIST_FILTER_KEYS.includes(key) ? splitList(raw) : [undefined]
    return values.map((value) => ({ key, value, label: FILTER_LABELS[key](value ?? raw, sources) }))
  })
}

// A saved search in words: `“react”, Remote, Senior`
export const describeFilters = (filters: Partial<Record<string, string>>, sources: readonly SourceSummary[] = []) =>
  filterChips(filters, sources).map((chip) => chip.label).join(', ') || 'All jobs'

// The search page's filters that are set: what a job alert saves
export const usedFilters = (filters: SearchFilterValues): Record<string, string> =>
  Object.fromEntries(FILTER_KEYS.flatMap((key) => (filters[key].trim() ? [[key, filters[key].trim()]] : [])))
