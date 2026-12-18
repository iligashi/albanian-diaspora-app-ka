import type { FulfilmentStatus, GiftPaymentStatus } from "./workflow"

/** Gift order statuses from before payment and fulfilment were split (roadmap task 16). */
export const LEGACY_GIFT_STATUSES = ["awaiting_payment", "payment_failed", "placed", "accepted", "out_for_delivery", "delivered", "rejected", "cancelled"] as const
export type LegacyGiftStatus = (typeof LEGACY_GIFT_STATUSES)[number]

type SplitStatus = { paymentStatus: GiftPaymentStatus; fulfilmentStatus?: FulfilmentStatus }

/**
 * What each old status becomes, before the ledger is asked about refunds. Also read by the
 * metrics (lib/services/metrics.ts), so orders the backfill hasn't reached count the same.
 */
export const LEGACY_GIFT_SPLIT: Readonly<Record<LegacyGiftStatus, SplitStatus>> = {
  awaiting_payment: { paymentStatus: "awaiting_payment" },
  payment_failed: { paymentStatus: "payment_failed" },
  placed: { paymentStatus: "paid", fulfilmentStatus: "pending_acceptance" },
  accepted: { paymentStatus: "paid", fulfilmentStatus: "accepted" },
  out_for_delivery: { paymentStatus: "paid", fulfilmentStatus: "dispatched" },
  delivered: { paymentStatus: "paid", fulfilmentStatus: "delivered" },
  rejected: { paymentStatus: "paid", fulfilmentStatus: "rejected" },
  cancelled: { paymentStatus: "paid", fulfilmentStatus: "cancelled" },
}

/**
 * Old order events (their history) keep the statuses they were written with. "placed" is
 * where payment went through, which is "paid" in today's events.
 */
export const LEGACY_PAID_EVENT = "placed"

/**
 * Splits an old single gift status into the payment and fulfilment statuses that
 * replace it. `refunded` says whether the ledger holds a successful refund: an old
 * cancelled or rejected order whose refund never went through stays "paid", so it
 * shows up in support's queue as "Refund not completed" instead of being hidden.
 */
export function splitLegacyGiftStatus(status: LegacyGiftStatus, refunded: boolean): SplitStatus {
  const split = LEGACY_GIFT_SPLIT[status]
  const ended = status === "rejected" || status === "cancelled"
  return ended && refunded ? { ...split, paymentStatus: "refunded" } : { ...split }
}
