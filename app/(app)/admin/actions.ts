"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { requireStepUp, requireUser } from "@/lib/auth/session"
import { assertFeature, isEnabled } from "@/lib/features"
import { runDuePlans } from "@/lib/services/plans"
import { sendBirthdayReminders } from "@/lib/services/reminders"
import { refundBill, setUserStatus, setVendorStatus, settleBill, signOutEverywhere } from "@/lib/services/admin"
import { BOOKING_STATUSES, FULFILMENT_STATUSES, type RefundStatus } from "@/lib/domain/workflow"
import { SUBJECT_KINDS } from "@/lib/models"
import { resetMfa } from "@/lib/services/mfa"
import { retryRefund } from "@/lib/services/refunds"
import { updateBooking, updateGiftOrder } from "@/lib/services/orders"
import { idSchema, settleBillSchema } from "@/lib/validation"

export async function settleBillAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bills")
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const input = parseForm(settleBillSchema, formData)
    await settleBill(input.billId, input.settlementReference, admin.id)
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Bill marked as settled. The customer has been notified." }
  })
}

const reason = z.string().trim().min(3, "Give a short reason").max(300)

export async function refundBillAction(billId: string, _to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bills")
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const bill = await refundBill(idSchema.parse(billId), reason.parse(note ?? ""), admin.id)
    revalidatePath("/admin", "layout")
    return { ok: true, message: `Bill refunded.${refundOutcome(bill)}` }
  })
}

export async function setVendorStatusAction(vendorId: string, status: "approved" | "suspended", note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const open = await setVendorStatus(admin.id, idSchema.parse(vendorId), z.enum(["approved", "suspended"]).parse(status), z.string().max(300).optional().parse(note))
    revalidatePath("/admin/vendors")
    if (status === "approved") return { ok: true, message: "Vendor approved and notified." }
    return { ok: true, message: open > 0 ? `Vendor suspended. ${open} open order(s) now need your decision.` : "Vendor suspended." }
  })
}

/** Support takes over a gift order, e.g. when its shop was suspended. */
export async function adminGiftAction(orderId: string, to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const order = await updateGiftOrder({ id: admin.id, role: "admin" }, idSchema.parse(orderId), z.enum(FULFILMENT_STATUSES).parse(to), z.string().trim().max(300).optional().parse(note))
    revalidatePath("/admin", "layout")
    return { ok: true, message: `Order updated. The customer has been notified.${refundOutcome(order)}` }
  })
}

/**
 * Support resolves a booking, e.g. when its provider was suspended. Not behind the
 * bookings flag: support must always be able to refund existing bookings.
 */
export async function adminBookingAction(bookingId: string, to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const booking = await updateBooking({ id: admin.id, role: "admin" }, idSchema.parse(bookingId), z.enum(BOOKING_STATUSES).parse(to), z.string().trim().max(300).optional().parse(note))
    revalidatePath("/admin", "layout")
    return { ok: true, message: `Booking updated. The customer has been notified.${refundOutcome(booking)}` }
  })
}

/** Support retries a failed refund (task 25), saying why. Not behind any feature flag: support must always be able to refund. */
export async function retryRefundAction(kind: string, orderId: string, _to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const tried = await retryRefund(admin.id, z.enum(SUBJECT_KINDS).parse(kind), idSchema.parse(orderId), reason.parse(note ?? ""))
    revalidatePath("/admin", "layout")
    return tried.status === "refund_completed"
      ? { ok: true, message: "The refund has gone through. The customer has been notified." }
      : { error: `The refund didn't go through: ${tried.error ?? "no answer yet"}. It will be tried again.` }
  })
}

/** What became of the refund a change opened, for support's confirmation message. */
function refundOutcome(order: { refundStatus?: RefundStatus | null; refundError?: string | null }) {
  if (order.refundStatus === "refund_completed") return " The refund has gone through."
  if (order.refundStatus === "refund_pending") return ` The refund didn't go through yet (${order.refundError ?? "no answer yet"}). It will be retried; follow it in Refunds.`
  return ""
}

export async function setUserStatusAction(userId: string, status: "active" | "disabled"): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    await setUserStatus(admin.id, idSchema.parse(userId), z.enum(["active", "disabled"]).parse(status))
    revalidatePath("/admin/users")
    return { ok: true, message: status === "active" ? "Account re-enabled." : "Account disabled. They've been signed out." }
  })
}

export async function signOutEverywhereAction(userId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    const ended = await signOutEverywhere(admin, idSchema.parse(userId))
    revalidatePath("/admin/users")
    return { ok: true, message: ended ? `Signed out of ${ended} ${ended === 1 ? "session" : "sessions"}.` : "They had no open sessions." }
  })
}

export async function resetMfaAction(userId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    requireStepUp(admin)
    await resetMfa(admin.id, idSchema.parse(userId))
    revalidatePath("/admin/users")
    return { ok: true, message: "Two-step sign-in reset. They've been signed out and will set it up again." }
  })
}

export async function runPlansAction(): Promise<ActionState> {
  return runAction(async () => {
    await requireUser("admin")
    const r = isEnabled("plans") ? await runDuePlans() : null
    const reminders = await sendBirthdayReminders()
    revalidatePath("/admin", "layout")
    const plans = !r ? "Recurring plans are switched off" : r.ran === 0 ? "No plans were due" : `Ran ${r.ran} plan(s): ${r.succeeded} placed, ${r.failed} failed${r.skipped ? `, ${r.skipped} skipped` : ""}`
    return { ok: true, message: `${plans}. ${reminders} birthday reminder(s) sent.` }
  })
}
