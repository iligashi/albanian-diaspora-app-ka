"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { requireUser } from "@/lib/auth/session"
import { assertFeature, isEnabled } from "@/lib/features"
import { runDuePlans } from "@/lib/services/plans"
import { sendBirthdayReminders } from "@/lib/services/reminders"
import { refundBill, setUserStatus, setVendorStatus, settleBill } from "@/lib/services/admin"
import { BOOKING_STATUSES, FULFILMENT_STATUSES } from "@/lib/domain/workflow"
import { updateBooking, updateGiftOrder } from "@/lib/services/orders"
import { idSchema, settleBillSchema } from "@/lib/validation"

export async function settleBillAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bills")
    const admin = await requireUser("admin")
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
    await refundBill(idSchema.parse(billId), reason.parse(note ?? ""), admin.id)
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Bill refunded." }
  })
}

export async function setVendorStatusAction(vendorId: string, status: "approved" | "suspended", note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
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
    await updateGiftOrder({ id: admin.id, role: "admin" }, idSchema.parse(orderId), z.enum(FULFILMENT_STATUSES).parse(to), z.string().trim().max(300).optional().parse(note))
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Order updated. The customer has been notified." }
  })
}

/**
 * Support resolves a booking, e.g. when its provider was suspended. Not behind the
 * bookings flag: support must always be able to refund existing bookings.
 */
export async function adminBookingAction(bookingId: string, to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await updateBooking({ id: admin.id, role: "admin" }, idSchema.parse(bookingId), z.enum(BOOKING_STATUSES).parse(to), z.string().trim().max(300).optional().parse(note))
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Booking updated. The customer has been notified." }
  })
}

export async function setUserStatusAction(userId: string, status: "active" | "disabled"): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await setUserStatus(admin.id, idSchema.parse(userId), z.enum(["active", "disabled"]).parse(status))
    revalidatePath("/admin/users")
    return { ok: true, message: status === "active" ? "Account re-enabled." : "Account disabled. They've been signed out." }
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
