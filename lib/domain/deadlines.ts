/**
 * Fulfilment deadlines for the gift pilot (docs/product/launch-scope.md, roadmap §4.3).
 * Pure functions: no I/O, so the same rule drives the vendor page, the admin
 * queue, the escalation job and the tests.
 *
 * A missed deadline never cancels or refunds anything by itself: it alerts support
 * (lib/services/escalations.ts), who decide what happens next.
 */
import type { FulfilmentStatus } from "./workflow"

/** Kosovo keeps Central European Time; Europe/Belgrade is the IANA zone that covers it. */
export const KOSOVO_TIME_ZONE = "Europe/Belgrade"
/** The shop must accept within this many hours of payment… */
export const ACCEPT_WITHIN_HOURS = 12
/** …or by this local hour on the delivery day, whichever comes first. */
export const ACCEPT_BY_LOCAL_HOUR = 10
/** The gift must be out for delivery by this local hour on the delivery day… */
export const DISPATCH_BY_LOCAL_HOUR = 16
/** …and delivered by this one. */
export const DELIVER_BY_LOCAL_HOUR = 20
/** How long after delivery the family can report a problem before the order counts as settled with the shop. */
export const CONFIRMATION_WINDOW_HOURS = 48

export const DEADLINES = ["acceptance", "dispatch", "delivery"] as const
export type Deadline = (typeof DEADLINES)[number]
/** How each deadline reads next to its time, e.g. "Accept by Mon 14 Dec, 10:00". */
export const DEADLINE_LABELS: Record<Deadline, string> = { acceptance: "Accept by", dispatch: "Out for delivery by", delivery: "Deliver by" }

/** Minutes the zone is ahead of UTC at `instant` (60 in winter, 120 in summer for Kosovo). */
function zoneOffsetMinutes(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(instant)
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"))
  return Math.round((asUtc - instant.getTime()) / 60_000)
}

/**
 * The UTC instant of `hour`:00 Kosovo time on the calendar day of `day`.
 * Delivery dates are stored at 12:00 UTC, so their UTC date is the local date.
 */
export function kosovoTimeOn(day: Date, hour: number) {
  const guess = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour))
  return new Date(guess.getTime() - zoneOffsetMinutes(guess, KOSOVO_TIME_ZONE) * 60_000)
}

const kosovoCalendarDate = new Intl.DateTimeFormat("en-CA", { timeZone: KOSOVO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })

/**
 * The Kosovo calendar day containing `instant`, as stored for delivery and booking
 * dates: 12:00 UTC on that day. Two instants on the same local day give the same value,
 * which is what lets the database compare days exactly (e.g. one booking per slot).
 */
export function kosovoDay(instant: Date) {
  return new Date(`${kosovoCalendarDate.format(instant)}T12:00:00Z`)
}

/** Whether the Kosovo calendar day of `day` (a delivery or visit date) has begun at `now`. */
export function dayHasCome(day: Date, now: Date) {
  return kosovoDay(now).getTime() >= kosovoDay(day).getTime()
}

/**
 * The latest delivery date (as stored, 12:00 UTC on the day) whose `hour`:00 Kosovo
 * cut-off has already passed at `now`. Orders delivering on or before it are past
 * that cut-off; orders after it aren't. Lets the database pre-filter late orders.
 */
export function lastDeliveryDayPastCutoff(hour: number, now: Date) {
  const today = kosovoDay(now)
  if (kosovoTimeOn(today, hour) <= now) return today
  return new Date(today.getTime() - 24 * 3_600_000)
}

/** When a placed gift order must be accepted by: 12h after payment or 10:00 on the delivery day, whichever is earlier. */
export function acceptanceDeadline(order: { paidAt: Date; deliveryDate: Date }) {
  const afterPayment = new Date(order.paidAt.getTime() + ACCEPT_WITHIN_HOURS * 3_600_000)
  const deliveryMorning = kosovoTimeOn(order.deliveryDate, ACCEPT_BY_LOCAL_HOUR)
  return afterPayment < deliveryMorning ? afterPayment : deliveryMorning
}

/**
 * The moment an order was paid: its "paid" event ("placed" on orders from before
 * payment and fulfilment were split), else when it was created.
 */
export function paidAt(order: { createdAt: Date; events?: Array<{ status: string; at?: Date | null }> }) {
  return order.events?.find((e) => e.status === "paid" || e.status === "placed")?.at ?? order.createdAt
}

type DeadlineInput = {
  fulfilmentStatus?: FulfilmentStatus | null
  deliveryDate: Date
  createdAt: Date
  events?: Array<{ status: string; at?: Date | null }>
}

/**
 * The deadline the shop is working to at its current step, or null when none applies
 * (finished, or already with support as an exception).
 */
export function currentDeadline(order: DeadlineInput): { deadline: Deadline; by: Date } | null {
  switch (order.fulfilmentStatus) {
    case "pending_acceptance":
      return { deadline: "acceptance", by: acceptanceDeadline({ paidAt: paidAt(order), deliveryDate: order.deliveryDate }) }
    case "accepted":
    case "preparing":
    case "ready":
      return { deadline: "dispatch", by: kosovoTimeOn(order.deliveryDate, DISPATCH_BY_LOCAL_HOUR) }
    case "dispatched":
      return { deadline: "delivery", by: kosovoTimeOn(order.deliveryDate, DELIVER_BY_LOCAL_HOUR) }
    default:
      return null
  }
}

/** The deadline this order has missed at `now`, if any. */
export function missedDeadline(order: DeadlineInput, now: Date): Deadline | null {
  const current = currentDeadline(order)
  return current && current.by <= now ? current.deadline : null
}

/** Until when the family can report a problem with a delivered order. */
export function confirmationWindowEnds(deliveredAt: Date) {
  return new Date(deliveredAt.getTime() + CONFIRMATION_WINDOW_HOURS * 3_600_000)
}

const kosovoDateTime = new Intl.DateTimeFormat("en-GB", { timeZone: KOSOVO_TIME_ZONE, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })

/** Formats a deadline in Kosovo time, which is what shops and support work to. */
export function formatKosovoTime(instant: Date) {
  return `${kosovoDateTime.format(instant)} (Kosovo time)`
}
