// How many characters must be inserted, deleted or changed to turn `a` into `b` (Levenshtein), for
// the feedback on an edited suggestion (#234): the number is sent, never the text. Two rows of
// the table at a time; past `cap` it stops counting and answers `cap`.
export function editDistance (a: string, b: string, cap = 10_000): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) >= cap) return cap
  if (a.length === 0) return Math.min(b.length, cap)
  if (b.length === 0) return Math.min(a.length, cap)
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  let current = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i
    let rowMin = i
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      const value = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution)
      current[j] = value
      if (value < rowMin) rowMin = value
    }
    if (rowMin >= cap) return cap
    ;[previous, current] = [current, previous]
  }
  return Math.min(previous[b.length] ?? cap, cap)
}
