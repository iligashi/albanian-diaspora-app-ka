"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { clientIp } from "@/lib/auth/client-ip"
import { requireStepUp, requireUser, type CurrentUser } from "@/lib/auth/session"
import { assertFeature, isEnabled } from "@/lib/features"
import { runDuePlans } from "@/lib/services/plans"
import { sendBirthdayReminders } from "@/lib/services/reminders"
import { refundBill, setUserStatus, setVendorStatus, settleBill, signOutEverywhere } from "@/lib/services/admin"
import { BOOKING_STATUSES, FULFILMENT_STATUSES, type RefundStatus } from "@/lib/domain/workflow"
import { SUBJECT_KINDS, type AuditAction, type AuditTargetKind } from "@/lib/models"
import { audited, type AuditEntry } from "@/lib/services/audit"
import { resetMfa } from "@/lib/services/mfa"
import { retryRefund } from "@/lib/services/refunds"
import { assignSupportMessage, markSupportMessageAnswered, markSupportMessageDone, reopenSupportMessage } from "@/lib/services/support"
import { assignGiftOrder } from "@/lib/services/order-owners"
import { resolveProblem, sendGiftToShop } from "@/lib/services/problems"
import { updateBooking, updateGiftOrder } from "@/lib/services/orders"
import { idSchema, settleBillSchema } from "@/lib/validation"

/** Who is acting, on what, for the audit log. Ids are clipped there, validated in `work`. */
async function entry(admin: CurrentUser, action: AuditAction, kind: AuditTargetKind, id: unknown, reason?: unknown, details?: Record<string, unknown>): Promise<AuditEntry> {
  return {
    actor: admin,
    action,
    target: { kind, id: typeof id === "string" ? id : undefined },
    reason: typeof reason === "string" && reason.trim() ? reason.trim() : undefined,
    details,
    ip: await clientIp(),
  }
}

export async function settleBillAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bills")
    const admin = await requireUser("admin")
    const reference = formData.get("settlementReference")
    await audited(await entry(admin, "bill.settle", "bill", formData.get("billId"), undefined, { reference: typeof reference === "string" ? reference.slice(0, 100) : undefined }), async () => {
      requireStepUp(admin)
      const input = parseForm(settleBillSchema, formData)
      await settleBill(input.billId, input.settlementReference, admin.id)
    })
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Bill marked as settled. The customer has been notified." }
  })
}

const reason = z.string().trim().min(3, "Give a short reason").max(300)

export async function refundBillAction(billId: string, _to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bills")
    const admin = await requireUser("admin")
    const bill = await audited(await entry(admin, "bill.refund", "bill", billId, note), () => {
      requireStepUp(admin)
      return refundBill(idSchema.parse(billId), reason.parse(note ?? ""), admin.id)
    })
    revalidatePath("/admin", "layout")
    return { ok: true, message: `Bill refunded.${refundOutcome(bill)}` }
  })
}

export async function setVendorStatusAction(vendorId: string, status: "approved" | "suspended", note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    const open = await audited(
      await entry(admin, "vendor.set_status", "vendor", vendorId, note, { to: String(status).slice(0, 20) }),
      () => {
        requireStepUp(admin)
        return setVendorStatus(admin.id, idSchema.parse(vendorId), z.enum(["approved", "suspended"]).parse(status), z.string().max(300).optional().parse(note))
      },
      (open) => ({ openOrders: open }),
    )
    revalidatePath("/admin/vendors")
    if (status === "approved") return { ok: true, message: "Vendor approved and notified." }
    return { ok: true, message: open > 0 ? `Vendor suspended. ${open} open order(s) now need your decision.` : "Vendor suspended." }
  })
}

/** Support takes over a gift order, e.g. when its shop was suspended. */
export async function adminGiftAction(orderId: string, to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    const order = await audited(
      await entry(admin, "gift.update", "gift", orderId, note, { to: String(to).slice(0, 40) }),
      () => {
        requireStepUp(admin)
        return updateGiftOrder({ id: admin.id, role: "admin" }, idSchema.parse(orderId), z.enum(FULFILMENT_STATUSES).parse(to), z.string().trim().max(300).optional().parse(note))
      },
      (o) => ({ refundStatus: o.refundStatus ?? undefined }),
    )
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
    const booking = await audited(
      await entry(admin, "booking.update", "booking", bookingId, note, { to: String(to).slice(0, 40) }),
      () => {
        requireStepUp(admin)
        return updateBooking({ id: admin.id, role: "admin" }, idSchema.parse(bookingId), z.enum(BOOKING_STATUSES).parse(to), z.string().trim().max(300).optional().parse(note))
      },
      (b) => ({ refundStatus: b.refundStatus ?? undefined }),
    )
    revalidatePath("/admin", "layout")
    return { ok: true, message: `Booking updated. The customer has been notified.${refundOutcome(booking)}` }
  })
}

/** Support retries a failed refund (task 25), saying why. Not behind any feature flag: support must always be able to refund. */
export async function retryRefundAction(kind: string, orderId: string, _to: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    // Bills, gift orders and bookings are each an audit target of their own; anything else is refused before it's recorded.
    const subject = z.enum(SUBJECT_KINDS).parse(kind)
    const tried = await audited(
      await entry(admin, "refund.retry", subject, orderId, note),
      () => {
        requireStepUp(admin)
        return retryRefund(admin.id, subject, idSchema.parse(orderId), reason.parse(note ?? ""))
      },
      (t) => ({ refundStatus: t.status, error: t.error?.slice(0, 200) }),
    )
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
    await audited(await entry(admin, "user.set_status", "user", userId, undefined, { to: String(status).slice(0, 20) }), () => {
      requireStepUp(admin)
      return setUserStatus(admin.id, idSchema.parse(userId), z.enum(["active", "disabled"]).parse(status))
    })
    revalidatePath("/admin/users")
    return { ok: true, message: status === "active" ? "Account re-enabled." : "Account disabled. They've been signed out." }
  })
}

export async function signOutEverywhereAction(userId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    const ended = await audited(
      await entry(admin, "user.sign_out_everywhere", "user", userId),
      () => {
        requireStepUp(admin)
        return signOutEverywhere(admin, idSchema.parse(userId))
      },
      (ended) => ({ sessionsEnded: ended }),
    )
    revalidatePath("/admin/users")
    return { ok: true, message: ended ? `Signed out of ${ended} ${ended === 1 ? "session" : "sessions"}.` : "They had no open sessions." }
  })
}

export async function resetMfaAction(userId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await audited(await entry(admin, "user.reset_mfa", "user", userId), () => {
      requireStepUp(admin)
      return resetMfa(admin.id, idSchema.parse(userId))
    })
    revalidatePath("/admin/users")
    return { ok: true, message: "Two-step sign-in reset. They've been signed out and will set it up again." }
  })
}

const ownerId = idSchema.nullable()

/** Gives a help-page message to an admin, or to nobody (null). `from` is the owner the page showed. */
export async function assignSupportMessageAction(messageId: string, from: string | null, to: string | null): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    const owner = await audited(
      await entry(admin, "support.assign", "support", messageId),
      () => {
        requireStepUp(admin)
        return assignSupportMessage(idSchema.parse(messageId), { from: ownerId.parse(from), to: ownerId.parse(to), by: admin.id })
      },
      (name) => ({ owner: name ?? "nobody" }),
    )
    revalidatePath("/admin/support")
    return { ok: true, message: owner ? `${owner} has this message now.` : "Nobody has this message now." }
  })
}

/** Gives a gift order to an admin to look after, or to nobody (null). `from` is the owner the page showed. */
export async function assignGiftOrderAction(orderId: string, from: string | null, to: string | null): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    const owner = await audited(
      await entry(admin, "gift.assign", "gift", orderId),
      () => {
        requireStepUp(admin)
        return assignGiftOrder(idSchema.parse(orderId), { from: ownerId.parse(from), to: ownerId.parse(to), by: admin.id })
      },
      (name) => ({ owner: name ?? "nobody" }),
    )
    revalidatePath("/admin", "layout")
    return { ok: true, message: owner ? `${owner} has this order now.` : "Nobody has this order now." }
  })
}

/** Records that support replied to a help-page message. */
export async function markSupportMessageAnsweredAction(messageId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await audited(await entry(admin, "support.answer", "support", messageId), () => {
      requireStepUp(admin)
      return markSupportMessageAnswered(idSchema.parse(messageId), admin.id)
    })
    revalidatePath("/admin/support")
    return { ok: true, message: "Marked as answered." }
  })
}

export async function reopenSupportMessageAction(messageId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await audited(await entry(admin, "support.reopen", "support", messageId), () => {
      requireStepUp(admin)
      return reopenSupportMessage(idSchema.parse(messageId))
    })
    revalidatePath("/admin/support")
    return { ok: true, message: "Message reopened." }
  })
}

/** Closes a help-page message. Step-up, like every admin action (policy.itest.ts). */
export async function markSupportMessageDoneAction(messageId: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await audited(await entry(admin, "support.done", "support", messageId), () => {
      requireStepUp(admin)
      return markSupportMessageDone(idSchema.parse(messageId), admin.id)
    })
    revalidatePath("/admin/support")
    return { ok: true, message: "Marked as done." }
  })
}

const problemKey = z.string().regex(/^[a-z_-]+:[\w:-]{1,180}$/, "Unknown problem.")

/** Support records how they dealt with a problem on the problems page. Changes nothing else. */
export async function resolveProblemAction(key: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await audited(await entry(admin, "problem.resolve", "problem", typeof key === "string" ? key.slice(0, 200) : undefined, note), () => {
      requireStepUp(admin)
      return resolveProblem(problemKey.parse(key), reason.parse(note ?? ""), admin.id)
    })
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Marked as handled." }
  })
}

/** The repair for a paid gift whose delivery never started: starts it and tells the shop. */
export async function sendGiftToShopAction(orderId: string, note?: string): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    await audited(await entry(admin, "gift.send_to_shop", "gift", orderId, note), () => {
      requireStepUp(admin)
      return sendGiftToShop(idSchema.parse(orderId), reason.parse(note ?? ""), admin.id)
    })
    revalidatePath("/admin", "layout")
    return { ok: true, message: "Sent to the shop. They've been told about the order." }
  })
}

export async function runPlansAction(): Promise<ActionState> {
  return runAction(async () => {
    const admin = await requireUser("admin")
    const { r, reminders } = await audited(
      await entry(admin, "jobs.run", "job", "plans-and-reminders"),
      // Places and charges every due plan: as sensitive as any other change support makes.
      async () => {
        requireStepUp(admin)
        return { r: isEnabled("plans") ? await runDuePlans() : null, reminders: await sendBirthdayReminders() }
      },
      ({ r, reminders }) => ({ plansRan: r?.ran ?? null, reminders }),
    )
    revalidatePath("/admin", "layout")
    const plans = !r ? "Recurring plans are switched off" : r.ran === 0 ? "No plans were due" : `Ran ${r.ran} plan(s): ${r.succeeded} placed, ${r.failed} failed${r.skipped ? `, ${r.skipped} skipped` : ""}`
    return { ok: true, message: `${plans}. ${reminders} birthday reminder(s) sent.` }
  })
}
