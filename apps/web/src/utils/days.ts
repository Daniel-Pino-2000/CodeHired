// Every day of the range, oldest first, so days without calls show as gaps
export function rangeDays (since: string, days: number): string[] {
  const start = new Date(`${since}T00:00:00Z`).getTime()
  return Array.from({ length: days }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10))
}
