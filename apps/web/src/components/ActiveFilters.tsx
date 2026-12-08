import type { SourceSummary } from '@codehired/shared/api'
import type { FilterKey, SearchFilterValues } from '../config.ts'
import { filterChips } from '../utils/filterLabels.ts'
import styles from './ActiveFilters.module.css'

interface ActiveFiltersProps {
  filters: SearchFilterValues
  sources: SourceSummary[]
  // `value` is given for a filter with several values: remove only that one
  onRemove: (key: FilterKey, value?: string) => void
  onClear: () => void
}

// The filters in use, each one a button that removes it. A filter with several values (see
// LIST_FILTER_KEYS) gets one chip per value.
export function ActiveFilters ({ filters, sources, onRemove, onClear }: ActiveFiltersProps) {
  const chips = filterChips(filters, sources)
  if (chips.length === 0) return null

  return (
    <div className={styles.chips}>
      <ul aria-label='Active filters'>
        {chips.map(({ key, value, label }) => (
          <li key={value === undefined ? key : `${key}:${value}`}>
            <button type='button' className={styles.chip} onClick={() => onRemove(key, value)} aria-label={`Remove filter: ${label}`}>
              <span className={styles.label}>{label}</span>
              <span aria-hidden='true' className={styles.remove}>×</span>
            </button>
          </li>
        ))}
      </ul>
      <button type='button' className={styles.clear} onClick={onClear}>Clear all</button>
    </div>
  )
}
