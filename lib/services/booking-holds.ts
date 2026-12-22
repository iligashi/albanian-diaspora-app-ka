import "server-only"
import { adminOrderHref } from "../admin-links"
import { bookingMachine } from "../domain/workflow"
import { Booking, Transaction, type BookingDoc } from "../models"
import { notify, notifyAdmins, transition } from "./core"
import { dispatchSoon } from "./outbox-relay"

/**
 * A booking holds its slot from the moment it's created, while its payment runs
 * (SLOT_HOLDING_BOOKING). Placing one takes seconds, so one still awaiting payment
 * after this long was interrupted: the process stopped, or the charge threw.
 */
export const ABANDONED_HOLD_AFTER_MS = 15 * 60_000

/**
 * Finishes bookings whose placement was interrupted, so they don't hold a provider's
 * slot forever. Each one is settled from the payment ledger, never guessed:
 *
 * - a succeeded charge → the booking goes ahead (`requested`), and the provider is told
 *   by the outbox consumer of that move's `booking.requested` event;
 * - a failed charge → `payment_failed`, with the provider's reason;
 * - no charge recorded → `payment_failed`, and support is alerted to check the payment
 *   provider for that reference, since a charge could have gone through just before
 *   the interruption. Nothing is refunded automatically.
 *
 * Moves are compare-and-set, so a placement finishing at the same moment wins and the
 * booking is left alone. Run from the scheduled job.
 *
 * Nobody is told from here (DC-009). Each move writes its outbox fact in the same
 * update, and that fact's consumer sends the notices: a crash right after the move
 * can't lose them, and a failed send is retried with the event.
 */
export async function releaseAbandonedBookingHolds(now = new Date()) {
  const stuck = await Booking.find({ status: "awaiting_payment", createdAt: { $lte: new Date(now.getTime() - ABANDONED_HOLD_AFTER_MS) } }).lean<BookingDoc[]>()
  const summary = { checked: stuck.length, confirmed: 0, failed: 0, unknown: 0 }
  for (const booking of stuck) {
    const charges = await Transaction.find({ subjectKind: "booking", subjectId: booking._id, type: "charge" }).lean()
    const paid = charges.find((t) => t.status === "succeeded")
    const declined = charges.find((t) => t.status === "failed")
    const outcome = paid ? "confirmed" : declined ? "failed" : "unknown"
    try {
      await transition({
        model: Booking,
        machine: bookingMachine,
        doc: booking,
        to: paid ? "requested" : "payment_failed",
        actor: "system",
        note: paid ? undefined : declined ? (declined.failureReason ?? "Payment failed") : "The payment didn't complete.",
        correlationId: (paid ?? declined)?.correlationId ?? undefined,
        // Read by announceReleasedHold, through this move's `booking.payment_failed` fact.
        factData: paid ? undefined : { releasedHold: true, paymentUnknown: outcome === "unknown" },
      })
    } catch {
      continue // it moved on by itself meanwhile
    }
    summary[outcome]++
    // The move's fact tells the provider (`booking.requested`, announcePaidOrder) or the
    // customer and support (`booking.payment_failed`, below). Handled now, best effort;
    // the scheduled job retries what fails.
    await dispatchSoon(Booking, booking._id)
  }
  return summary
}

/**
 * Tells the customer their booking wasn't placed, and support to check the provider when
 * no payment was recorded. The outbox consumer of a released hold's `booking.payment_failed`
 * fact runs it, maybe more than once: every notice is keyed, so each goes out once.
 */
export async function announceReleasedHold(bookingId: string, paymentUnknown: boolean) {
  const booking = await Booking.findById(bookingId).select("customer reference").lean<Pick<BookingDoc, "_id" | "customer" | "reference">>()
  if (!booking) return
  const key = `booking-hold:${booking._id}`
  await notify(booking.customer, `Booking ${booking.reference} not placed`, "We couldn't confirm the payment, so the time slot was released. Please book again.", `/services/bookings/${booking._id}`, `${key}:customer`)
  if (paymentUnknown) {
    await notifyAdmins(
      `Check payment for ${booking.reference}`,
      "Placing this booking was interrupted before its payment was recorded, so it was released. Check the payment provider for this reference and refund any charge.",
      key,
      adminOrderHref("booking", booking._id),
    )
  }
}
