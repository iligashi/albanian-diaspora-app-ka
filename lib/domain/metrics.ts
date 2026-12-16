/**
 * The arithmetic behind the admin metrics page (DC-014): kept apart from the queries so it
 * can be checked on its own. Rates are null when there is nothing to divide by, so the page
 * can say "no orders yet" instead of showing 0%.
 */

import { DELIVER_BY_LOCAL_HOUR, kosovoTimeOn } from "./deadlines"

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

/** A paid gift order, as the metrics read it: who, which shop, when it was due, and when it got there. */
export type PaidOrderFacts = {
  customer: string
  vendor: string
  vendorName?: string
  deliveryDate: Date
  delivered: boolean
  paidAt?: Date
  acceptedAt?: Date
  deliveredAt?: Date
}

/**
 * Delivered by the delivery deadline: 20:00 Kosovo time on the delivery day, the same
 * deadline the escalation job alerts on. Null when the delivery time isn't known.
 */
export function deliveredOnTime(order: Pick<PaidOrderFacts, "deliveryDate" | "deliveredAt">): boolean | null {
  if (!order.deliveredAt) return null
  return order.deliveredAt.getTime() <= kosovoTimeOn(order.deliveryDate, DELIVER_BY_LOCAL_HOUR).getTime()
}

/**
 * What the period's paid orders say: delivery on time, medians, the busiest shops and how
 * many customers ordered again. Unpaid and failed orders aren't customers ordering.
 */
export function summarisePaidOrders(orders: readonly PaidOrderFacts[], topShops = 5) {
  const hoursBetween = (a?: Date, b?: Date) => (a && b ? (b.getTime() - a.getTime()) / 3_600_000 : NaN)
  const timed = orders.map((o) => ({ ...o, onTime: o.delivered ? deliveredOnTime(o) : null }))
  const known = timed.filter((o) => o.onTime !== null)

  const shops = new Map<string, { id: string; name?: string; orders: number; delivered: number; timed: number; onTime: number }>()
  for (const o of timed) {
    const s = shops.get(o.vendor) ?? { id: o.vendor, orders: 0, delivered: 0, timed: 0, onTime: 0 }
    // Orders arrive oldest first, so this is the shop's latest name.
    s.name = o.vendorName ?? s.name
    s.orders++
    if (o.delivered) s.delivered++
    if (o.onTime !== null) s.timed++
    if (o.onTime) s.onTime++
    shops.set(o.vendor, s)
  }
  const perCustomer = new Map<string, number>()
  for (const o of orders) perCustomer.set(o.customer, (perCustomer.get(o.customer) ?? 0) + 1)

  return {
    deliveredTimed: known.length,
    deliveredOnTime: known.filter((o) => o.onTime).length,
    onTime: rate(known.filter((o) => o.onTime).length, known.length),
    hoursToAccept: median(orders.map((o) => hoursBetween(o.paidAt, o.acceptedAt))),
    hoursToDeliver: median(orders.map((o) => hoursBetween(o.paidAt, o.deliveredAt))),
    topShops: [...shops.values()]
      .sort((a, b) => b.orders - a.orders || a.id.localeCompare(b.id))
      .slice(0, topShops)
      .map((s) => ({ id: s.id, name: s.name ?? "Unnamed shop", orders: s.orders, delivered: s.delivered, onTime: rate(s.onTime, s.timed) })),
    customers: { active: perCustomer.size, repeat: [...perCustomer.values()].filter((n) => n >= 2).length },
  }
}
