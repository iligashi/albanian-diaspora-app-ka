"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { requireUser } from "@/lib/auth/session"
import { z } from "zod"
import { BOOKING_STATUSES, FULFILMENT_STATUSES } from "@/lib/domain/workflow"
import { deleteRecipient, payBill, placeGiftOrder, requestBooking, reviewBooking, saveRecipient, updateBooking, updateGiftOrder } from "@/lib/services/orders"
import { getBillProvider } from "@/lib/domain/catalog"
import { assertFeature, isEnabled } from "@/lib/features"
import { parsePaymentSource } from "@/lib/services/core"
import { attachVoiceNote, readUpload } from "@/lib/services/media"
import { createPlan } from "@/lib/services/plans"
import { billSchema, bookingSchema, giftOrderSchema, idSchema, recipientSchema, reviewSchema, versionSchema } from "@/lib/validation"

export async function saveRecipientAction(recipientId: string | undefined, _: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("customer")
    const input = parseForm(recipientSchema, formData)
    const editing = recipientId ? { id: idSchema.parse(recipientId), version: versionSchema.parse(formData.get("version")) } : undefined
    try {
      await saveRecipient(user.id, input, editing)
    } finally {
      // Also after a refused save, so reopening the form shows what's stored now.
      revalidatePath("/family")
    }
    return { ok: true, message: recipientId ? "Changes saved" : `${input.fullName} added` }
  })
}

export async function deleteRecipientAction(recipientId: string): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("customer")
    await deleteRecipient(user.id, idSchema.parse(recipientId))
    revalidatePath("/family")
    return { ok: true, message: "Family member removed" }
  })
}

/** Paying from a wallet and repeating an order are separate features; refuse them while switched off. */
function assertCheckoutChoices(input: { payWith: string; repeat: string }) {
  if (input.payWith !== "card") assertFeature("wallets")
  if (input.repeat !== "once") assertFeature("plans")
}

/**
 * Creates a recurring plan from the order the customer just placed, when they chose
 * "Repeat". Keyed by the checkout, so a retried checkout finishes a plan its first try
 * didn't get to, and never makes a second one.
 */
async function maybeCreatePlan(customerId: string, repeat: string, plan: Parameters<typeof createPlan>[1]) {
  if (repeat === "once") return
  await createPlan(customerId, plan)
}

/**
 * Order states that get no plan or voice note: not paid (yet), or already ended. A
 * resubmission can find the order still `awaiting_payment` while the first submission
 * pays it; that submission finishes the rest.
 */
const UNPAID_OR_ENDED = new Set(["awaiting_payment", "payment_failed", "refunded", "cancelled", "declined"])

export async function payBillAction(_: ActionState, formData: FormData): Promise<ActionState> {
  let id = ""
  const result = await runAction(async () => {
    assertFeature("bills")
    const user = await requireUser("customer")
    const input = parseForm(billSchema, formData)
    assertCheckoutChoices(input)
    const bill = await payBill(user.id, input, { source: parsePaymentSource(input.payWith), idempotencyKey: input.idempotencyKey })
    id = bill._id.toString()
    // Also on a resubmission, in case the first submission failed before making the plan.
    if (!UNPAID_OR_ENDED.has(bill.status) && input.repeat !== "once") {
      await maybeCreatePlan(user.id, input.repeat, {
        checkoutKey: input.idempotencyKey,
        kind: "bill",
        title: `${bill.providerName ?? getBillProvider(input.provider)!.name} for ${bill.recipient.fullName}`,
        recipientId: input.recipientId,
        interval: input.repeat,
        payWith: input.payWith,
        firstOccurrence: new Date(),
        bill: { provider: input.provider, providerName: bill.providerName ?? undefined, accountNumber: input.accountNumber, amountCents: input.amount },
      })
    }
  })
  if (result.ok) redirect(`/bills/${id}?new=1`)
  return result
}

export async function placeGiftOrderAction(_: ActionState, formData: FormData): Promise<ActionState> {
  let id = ""
  const result = await runAction(async () => {
    const user = await requireUser("customer")
    const input = parseForm(giftOrderSchema, formData)
    assertCheckoutChoices(input)
    // Check the voice note before charging, so a bad file never leaves a paid order behind.
    const voice = isEnabled("voice_notes") ? await readUpload(formData.get("voiceNote"), "voice") : null
    const order = await placeGiftOrder(user.id, input, { source: parsePaymentSource(input.payWith), idempotencyKey: input.idempotencyKey })
    id = order._id.toString()
    // Also on a resubmission, in case the first submission failed before finishing these; both happen once.
    if (UNPAID_OR_ENDED.has(order.paymentStatus)) return
    if (voice) await attachVoiceNote(user.id, order._id, voice)
    if (input.repeat !== "once") {
      await maybeCreatePlan(user.id, input.repeat, {
        checkoutKey: input.idempotencyKey,
        kind: "gift",
        title: `${order.items[0].name} for ${order.recipient.fullName}`,
        recipientId: input.recipientId,
        interval: input.repeat,
        payWith: input.payWith,
        firstOccurrence: input.deliveryDate,
        gift: { productId: input.productId, quantity: input.quantity, message: input.message },
      })
    }
  })
  if (result.ok) redirect(`/gifts/orders/${id}?new=1`)
  return result
}

export async function requestBookingAction(_: ActionState, formData: FormData): Promise<ActionState> {
  let id = ""
  const result = await runAction(async () => {
    assertFeature("bookings")
    const user = await requireUser("customer")
    const input = parseForm(bookingSchema, formData)
    assertCheckoutChoices(input)
    const booking = await requestBooking(user.id, input, { source: parsePaymentSource(input.payWith), idempotencyKey: input.idempotencyKey })
    id = booking._id.toString()
    // Also on a resubmission, in case the first submission failed before making the plan.
    if (!UNPAID_OR_ENDED.has(booking.status) && input.repeat !== "once") {
      await maybeCreatePlan(user.id, input.repeat, {
        checkoutKey: input.idempotencyKey,
        kind: "booking",
        title: `${booking.offeringTitle} for ${booking.recipient.fullName}`,
        recipientId: input.recipientId,
        interval: input.repeat,
        payWith: input.payWith,
        firstOccurrence: input.date,
        booking: { offeringId: input.offeringId, timeSlot: input.timeSlot, notes: input.notes },
      })
    }
  })
  if (result.ok) redirect(`/services/bookings/${id}?new=1`)
  return result
}

export async function cancelGiftOrderAction(orderId: string, to: string): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("customer")
    await updateGiftOrder({ id: user.id, role: "customer" }, idSchema.parse(orderId), z.enum(FULFILMENT_STATUSES).parse(to))
    revalidatePath(`/gifts/orders/${orderId}`)
    return { ok: true, message: "Order cancelled. Your refund is on its way." }
  })
}

export async function cancelBookingAction(bookingId: string, to: string): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bookings")
    const user = await requireUser("customer")
    await updateBooking({ id: user.id, role: "customer" }, idSchema.parse(bookingId), z.enum(BOOKING_STATUSES).parse(to))
    revalidatePath(`/services/bookings/${bookingId}`)
    return { ok: true, message: "Booking cancelled. Your refund is on its way." }
  })
}

export async function reviewBookingAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bookings")
    const user = await requireUser("customer")
    const input = parseForm(reviewSchema, formData)
    await reviewBooking(user.id, input)
    revalidatePath(`/services/bookings/${input.bookingId}`)
    return { ok: true, message: "Thanks for your review" }
  })
}
