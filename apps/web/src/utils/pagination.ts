// A gap of skipped pages, shown as "…"
export const GAP = 'gap'

export type PageItem = number | typeof GAP

// Pages either side of the current one
const SIBLINGS = 1
// First + gap + siblings and current + gap + last: the list never grows past this
const MAX_ITEMS = 2 * SIBLINGS + 5

// The page buttons to show: the first and last page, the current one with its neighbours, and
// gaps for the rest, always the same number of items so the row doesn't jump while paging.
// `1 … 41 42 43 … 412` for page 42 of 412; `1 2 3 4 5 … 412` near the start.
export function pageItems (current: number, total: number): PageItem[] {
  if (total <= MAX_ITEMS) return range(1, total)

  // A gap stands for at least two pages, so near an end the window widens instead
  const edge = MAX_ITEMS - 2
  if (current <= edge - SIBLINGS) return [...range(1, edge), GAP, total]
  if (current > total - edge + SIBLINGS) return [1, GAP, ...range(total - edge + 1, total)]

  return [1, GAP, ...range(current - SIBLINGS, current + SIBLINGS), GAP, total]
}

function range (from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index)
}
