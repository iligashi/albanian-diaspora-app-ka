/**
 * Fulfilment deadlines for the gift pilot (docs/product/launch-scope.md).
 * Pure functions: no I/O, so the same rule drives the vendor page, the admin
 * queue and the tests.
 */

/** Kosovo keeps Central European Time; Europe/Belgrade is the IANA zone that covers it. */
export const KOSOVO_TIME_ZONE = "Europe/Belgrade"
/** The shop must accept within this many hours of payment… */
export const ACCEPT_WITHIN_HOURS = 12
/** …or by this local hour on the delivery day, whichever comes first. */
export const ACCEPT_BY_LOCAL_HOUR = 10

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

/**
 * The latest delivery date (as stored, 12:00 UTC on the day) whose 10:00 Kosovo
 * acceptance cut-off has already passed at `now`. Orders delivering on or before
 * it are past the morning deadline; orders after it aren't.
 */
export function lastDeliveryDayPastMorningCutoff(now: Date) {
  const local = new Intl.DateTimeFormat("en-CA", { timeZone: KOSOVO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
  const today = new Date(`${local}T12:00:00Z`)
  if (kosovoTimeOn(today, ACCEPT_BY_LOCAL_HOUR) <= now) return today
  return new Date(today.getTime() - 24 * 3_600_000)
}

/** When a placed gift order must be accepted by: 12h after payment or 10:00 on the delivery day, whichever is earlier. */
export function acceptanceDeadline(order: { paidAt: Date; deliveryDate: Date }) {
  const afterPayment = new Date(order.paidAt.getTime() + ACCEPT_WITHIN_HOURS * 3_600_000)
  const deliveryMorning = kosovoTimeOn(order.deliveryDate, ACCEPT_BY_LOCAL_HOUR)
  return afterPayment < deliveryMorning ? afterPayment : deliveryMorning
}

/** The moment an order was paid: its first "placed" event, else when it was created. */
export function paidAt(order: { createdAt: Date; events?: Array<{ status: string; at?: Date | null }> }) {
  return order.events?.find((e) => e.status === "placed")?.at ?? order.createdAt
}

const kosovoDateTime = new Intl.DateTimeFormat("en-GB", { timeZone: KOSOVO_TIME_ZONE, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })

/** Formats a deadline in Kosovo time, which is what shops and support work to. */
export function formatKosovoTime(instant: Date) {
  return `${kosovoDateTime.format(instant)} (Kosovo time)`
}
