/**
 * Who has to act on a paid gift order, and by when (roadmap DC-05). Pure functions, so the
 * admin queues, the order page and the tests share one rule.
 *
 * While an order is on track it's the shop's, against the deadline of its current step
 * (./deadlines.ts). Once something is wrong it's support's: an admin has to take it by one
 * time and settle it by another. Times are from docs/operations/escalation-plan.md.
 *
 * Passing any of these times changes nothing about the order by itself.
 */
import { currentDeadline, DISPATCH_BY_LOCAL_HOUR, kosovoDay, kosovoTimeOn, missedDeadline, paidAt, type Deadline } from "./deadlines"
import { OPEN_FULFILMENT, type FulfilmentStatus, type GiftPaymentStatus, type RefundStatus } from "./workflow"

export const ATTENTION_REASONS = ["not_sent", "shop_suspended", "exception", "refund_failed", "refund_pending", "not_delivered", "not_dispatched", "not_accepted"] as const
export type AttentionReason = (typeof ATTENTION_REASONS)[number]

export const ORDER_QUEUES = ["unaccepted", "overdue", "reported", "failed"] as const
export type OrderQueue = (typeof ORDER_QUEUES)[number]

/** Each reason belongs to exactly one queue, so an order is never listed in two. */
export const QUEUE_OF: Record<AttentionReason, OrderQueue> = {
  not_accepted: "unaccepted",
  not_dispatched: "overdue",
  not_delivered: "overdue",
  exception: "reported",
  not_sent: "failed",
  shop_suspended: "failed",
  refund_failed: "failed",
  refund_pending: "failed",
}

/** Hours from when the problem began: for an admin to take the order, and for it to be settled. */
export const SUPPORT_TARGET_HOURS: Record<AttentionReason, { take: number; settle: number }> = {
  not_accepted: { take: 2, settle: 24 },
  not_dispatched: { take: 1, settle: 24 },
  not_delivered: { take: 1, settle: 24 },
  exception: { take: 2, settle: 24 },
  not_sent: { take: 4, settle: 24 },
  shop_suspended: { take: 24, settle: 24 },
  refund_failed: { take: 24, settle: 72 },
  refund_pending: { take: 24, settle: 72 },
}

/** Reasons that leave the gift undelivered while there may still be time, so waiting past the delivery day's cut-off is too late. */
const BEFORE_DISPATCH: readonly AttentionReason[] = ["not_accepted", "not_sent", "shop_suspended"]

export type QueuedOrder = {
  paymentStatus: GiftPaymentStatus
  fulfilmentStatus?: FulfilmentStatus | null
  refundStatus?: RefundStatus | null
  deliveryDate: Date
  createdAt: Date
  events?: Array<{ status: string; at?: Date | null }>
}

/** The order's shop, if it can't act: not approved (any more), and since when, if known. */
export type InactiveShop = { since?: Date | null }

const MISSED: Record<Deadline, AttentionReason> = { acceptance: "not_accepted", dispatch: "not_dispatched", delivery: "not_delivered" }

/**
 * Why an order needs support, or null when it's on track or finished. Checked in order of
 * urgency: an order the shop never got or can't act on, then a reported problem or a stuck
 * refund, which already hurts the family; a missed deadline is a warning.
 */
export function attentionReason(order: QueuedOrder, inactiveShop: InactiveShop | undefined, now: Date): AttentionReason | null {
  const step = order.fulfilmentStatus
  if (!step) return order.paymentStatus === "paid" ? "not_sent" : null
  if ((step === "rejected" || step === "cancelled") && order.paymentStatus === "paid") {
    return order.refundStatus === "refund_pending" ? "refund_pending" : "refund_failed"
  }
  if (!(OPEN_FULFILMENT as readonly string[]).includes(step)) return null
  if (inactiveShop) return "shop_suspended"
  if (step === "exception") return "exception"
  const missed = missedDeadline(order, now)
  return missed ? MISSED[missed] : null
}

/** When the order last reached `status`; when it was paid, if its history doesn't say. */
function reachedAt(order: QueuedOrder, status: string) {
  return order.events?.findLast((e) => e.status === status)?.at ?? paidAt(order)
}

/** When the problem began, which is what support's times count from. */
function problemSince(order: QueuedOrder, reason: AttentionReason, inactiveShop: InactiveShop | undefined): Date {
  switch (reason) {
    case "not_sent":
      return paidAt(order)
    case "shop_suspended":
      return later(paidAt(order), inactiveShop?.since ?? paidAt(order))
    case "exception":
    case "refund_failed":
    case "refund_pending":
      return reachedAt(order, order.fulfilmentStatus!)
    default:
      // A missed deadline: the problem began when it passed.
      return currentDeadline(order)?.by ?? paidAt(order)
  }
}

const later = (a: Date, b: Date) => (a > b ? a : b)
const earlier = (a: Date, b: Date) => (a < b ? a : b)
const hoursAfter = (from: Date, hours: number) => new Date(from.getTime() + hours * 3_600_000)

/** By when support has to take an order with this problem, and to settle it. */
export function supportTargets(order: QueuedOrder, reason: AttentionReason, inactiveShop?: InactiveShop) {
  const since = problemSince(order, reason, inactiveShop)
  const hours = SUPPORT_TARGET_HOURS[reason]
  const target = { since, takeBy: hoursAfter(since, hours.take), settleBy: hoursAfter(since, hours.settle) }
  if (!BEFORE_DISPATCH.includes(reason)) return target
  // The gift is due today (or was): there's no time to wait, so act at once.
  if (kosovoDay(since) >= kosovoDay(order.deliveryDate)) target.takeBy = since
  // Settled in time for the gift to still go out, but never due before it had to be taken.
  const cutoff = kosovoTimeOn(order.deliveryDate, DISPATCH_BY_LOCAL_HOUR)
  target.takeBy = earlier(target.takeBy, later(since, cutoff))
  target.settleBy = earlier(target.settleBy, later(target.takeBy, cutoff))
  return target
}

export type Responsibility = {
  /** Whose turn it is. */
  with: "shop" | "support"
  /** What has to happen by `by`: the shop's current step, or support taking or settling the order. */
  task: Deadline | "take" | "settle"
  by: Date
  overdue: boolean
}

/**
 * Whose turn it is and by when. Every paid order that isn't finished has an answer; null
 * for the rest (unpaid, delivered, or refunded). `taken`: an admin who can still act has it.
 */
export function responsibility(order: QueuedOrder, opts: { inactiveShop?: InactiveShop; taken: boolean; now: Date }): Responsibility | null {
  const reason = attentionReason(order, opts.inactiveShop, opts.now)
  if (reason) {
    const { takeBy, settleBy } = supportTargets(order, reason, opts.inactiveShop)
    const by = opts.taken ? settleBy : takeBy
    return { with: "support", task: opts.taken ? "settle" : "take", by, overdue: by <= opts.now }
  }
  const step = currentDeadline(order)
  return step && { with: "shop", task: step.deadline, by: step.by, overdue: false }
}
