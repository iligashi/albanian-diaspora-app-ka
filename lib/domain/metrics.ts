/**
 * The arithmetic behind the admin metrics page (DC-014): kept apart from the queries so it
 * can be checked on its own. Rates are null when there is nothing to divide by, so the page
 * can say "no orders yet" instead of showing 0%.
 */

export const METRIC_PERIODS = [7, 30, 90] as const
export type MetricPeriod = (typeof METRIC_PERIODS)[number]

export function parsePeriod(raw: string | undefined): MetricPeriod {
  const n = Number(raw)
  return (METRIC_PERIODS as readonly number[]).includes(n) ? (n as MetricPeriod) : 30
}

/** The last `days` days up to `now`, and the same length just before, to compare with. */
export function periods(days: number, now: Date) {
  const length = days * 24 * 60 * 60 * 1000
  const current = { from: new Date(now.getTime() - length), to: now }
  const previous = { from: new Date(now.getTime() - 2 * length), to: current.from }
  return { current, previous }
}

/** part / whole, or null when whole is 0. */
export function rate(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null
}

/** Relative change from `before` to `now`: 0.25 for +25%. Null when there was nothing before. */
export function change(now: number, before: number): number | null {
  return before > 0 ? (now - before) / before : null
}

/** The middle value (the mean of the two middle ones for an even count), or null for none. */
export function median(values: readonly number[]): number | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** "2026-12-16" for the calendar day `at` falls on in `timeZone`. */
export function dayKey(at: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at)
}

/**
 * Every calendar day (in `timeZone`) from `from` to `to`, each with the counts given for it
 * or zeros, so a chart shows quiet days instead of skipping them.
 */
export function fillDays<T extends Record<string, number>>(from: Date, to: Date, timeZone: string, byDay: ReadonlyMap<string, T>, zero: T): { day: string; values: T }[] {
  const days: string[] = []
  // Steps of 6 hours can't skip a day, even across a daylight-saving change.
  for (let t = from.getTime(); t <= to.getTime(); t += 6 * 60 * 60 * 1000) {
    const key = dayKey(new Date(t), timeZone)
    if (days[days.length - 1] !== key) days.push(key)
  }
  const last = dayKey(to, timeZone)
  if (days[days.length - 1] !== last) days.push(last)
  return days.map((day) => ({ day, values: byDay.get(day) ?? zero }))
}
