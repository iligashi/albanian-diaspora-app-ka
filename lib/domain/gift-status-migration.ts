import type { FulfilmentStatus, GiftPaymentStatus } from "./workflow"

/** Gift order statuses from before payment and fulfilment were split (roadmap task 16). */
export const LEGACY_GIFT_STATUSES = ["awaiting_payment", "payment_failed", "placed", "accepted", "out_for_delivery", "delivered", "rejected", "cancelled"] as const
export type LegacyGiftStatus = (typeof LEGACY_GIFT_STATUSES)[number]

/**
 * Splits an old single gift status into the payment and fulfilment statuses that
 * replace it. `refunded` says whether the ledger holds a successful refund: an old
 * cancelled or rejected order whose refund never went through stays "paid", so it
 * shows up in support's queue as "Refund not completed" instead of being hidden.
 */
export function splitLegacyGiftStatus(status: LegacyGiftStatus, refunded: boolean): { paymentStatus: GiftPaymentStatus; fulfilmentStatus?: FulfilmentStatus } {
  switch (status) {
    case "awaiting_payment":
    case "payment_failed":
      return { paymentStatus: status }
    case "placed":
      return { paymentStatus: "paid", fulfilmentStatus: "pending_acceptance" }
    case "accepted":
    case "delivered":
      return { paymentStatus: "paid", fulfilmentStatus: status }
    case "out_for_delivery":
      return { paymentStatus: "paid", fulfilmentStatus: "dispatched" }
    case "rejected":
    case "cancelled":
      return { paymentStatus: refunded ? "refunded" : "paid", fulfilmentStatus: status }
  }
}
