import "server-only"
import { bookingMachine } from "../domain/workflow"
import { Booking, Transaction, User, Vendor, type BookingDoc } from "../models"
import { formatDate } from "../utils"
import { notify, transition } from "./core"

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
 * - a succeeded charge → the booking goes ahead (`requested`) and the provider is told;
 * - a failed charge → `payment_failed`, with the provider's reason;
 * - no charge recorded → `payment_failed`, and support is alerted to check the payment
 *   provider for that reference, since a charge could have gone through just before
 *   the interruption. Nothing is refunded automatically.
 *
 * Moves are compare-and-set, so a placement finishing at the same moment wins and the
 * booking is left alone. Run from the scheduled job.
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
      })
    } catch {
      continue // it moved on by itself meanwhile
    }
    summary[outcome]++

    const href = `/services/bookings/${booking._id}`
    if (paid) {
      const vendor = await Vendor.findById(booking.vendor).select("user").lean()
      if (vendor) await notify(vendor.user, "New booking request", `${booking.reference}: ${booking.offeringTitle} on ${formatDate(booking.date)}, ${booking.timeSlot}, in ${booking.recipient.city}.`, `/vendor/bookings/${booking._id}`)
      continue
    }
    await notify(booking.customer, `Booking ${booking.reference} not placed`, "We couldn't confirm the payment, so the time slot was released. Please book again.", href)
    if (outcome === "unknown") {
      const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
      await Promise.all(
        admins.map((a) =>
          notify(a._id, `Check payment for ${booking.reference}`, "Placing this booking was interrupted before its payment was recorded, so it was released. Check the payment provider for this reference and refund any charge.", "/admin"),
        ),
      )
    }
  }
  return summary
}
