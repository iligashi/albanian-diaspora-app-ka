import "server-only"
import { Types, type Model } from "mongoose"
import type { z } from "zod"
import { getBillProvider } from "../domain/catalog"
import { billMachine, bookingMachine, giftFulfilmentMachine, giftPaymentMachine, TransitionError, type Actor, type BookingStatus, type FulfilmentStatus } from "../domain/workflow"
import { DEFAULT_CURRENCY, format, money, type Money } from "../domain/money"
import { quoteBill, quoteBooking, quoteGift, quoteTotals } from "../domain/pricing"
import { dayHasCome, kosovoDay } from "../domain/deadlines"
import { requestHash } from "../domain/idempotency"
import { Bill, Booking, BOOKING_SLOT_INDEX, GiftOrder, Offering, Product, Recipient, Vendor, Wallet, type BillDoc, type BookingDoc, type GiftOrderDoc, type RecipientDoc } from "../models"
import { enforceRateLimit } from "../rate-limit"
import { formatDate, humanize, makeReference } from "../utils"
import type { billSchema, bookingSchema, giftOrderSchema, recipientSchema, reviewSchema } from "../validation"
import {
  AppError,
  assertCanPay,
  atVersion,
  CHANGED_ELSEWHERE,
  charge,
  ConflictError,
  currencyOf,
  newCorrelationId,
  nextVersion,
  notify,
  notifyAdmins,
  transition,
  type Editing,
  type PaymentSource,
} from "./core"
import { dispatchSoon } from "./outbox-relay"
import { refundNow } from "./refunds"

/**
 * Options shared by every order: how to pay, the recurring plan that created it (if
 * any), and the checkout's idempotency key. Checkouts send a key; plan orders don't
 * need one, as each occurrence is claimed once (lib/services/plans.ts).
 */
export type OrderOptions = { source?: PaymentSource; planId?: Types.ObjectId; idempotencyKey?: string }

const oid = (id: string) => new Types.ObjectId(id)

/**
 * A customer paying from a wallet that holds too little is told so before anything is
 * placed, instead of getting a failed order. A plan's scheduled run skips this: its
 * failed try is recorded, and the family is told about it.
 */
async function assertWalletCovers(customerId: string, opts: OrderOptions, total: Money) {
  if (opts.planId || opts.source?.type !== "wallet") return
  const wallet = await Wallet.findOne({ _id: opts.source.walletId, "members.user": customerId }).select("name balanceCents").lean()
  if (wallet && wallet.balanceCents < total.amount) {
    throw new AppError(`${wallet.name} has ${format(money(wallet.balanceCents, total.currency))}, and this costs ${format(total)}. Top it up or pay by card.`)
  }
}

/** Orders one account can place in an hour: well above what a family does, well below a script or stolen-card testing. */
export const ORDERS_PER_HOUR = 20

/**
 * Checked just before an order is made: after a resubmitted checkout got its first order
 * back, so a retry is never refused, and after mistakes in the form, which don't count.
 * Plans don't count either.
 */
async function assertOrderPace(customerId: string, opts: OrderOptions) {
  if (opts.planId) return
  await enforceRateLimit(`order:${customerId}`, ORDERS_PER_HOUR, 60 * 60 * 1000, (minutes) => `You've placed a lot of orders in the last hour. Nothing was charged for this one. Try again in ${minutes} minutes, or contact support.`)
}

/** A checkout's key and the fingerprint of what it asked for, stored on the order it places. */
type Checkout = { idempotencyKey: string; requestHash: string }

function checkoutOf(kind: string, request: Record<string, unknown>, opts: OrderOptions): Checkout | undefined {
  if (!opts.idempotencyKey) return undefined
  return { idempotencyKey: opts.idempotencyKey, requestHash: requestHash(kind, { ...request, source: opts.source ?? { type: "card" } }) }
}

/** An order an earlier submission of the same checkout placed. Its side effects (plan, voice note) were that submission's to do. */
export type Replayed<T> = T & { replayed: true }

export function isReplay(order: object): boolean {
  return "replayed" in order && order.replayed === true
}

/**
 * The order this checkout already placed, if any (roadmap §5.4). A double submit, a
 * retried request or a second tab gets the first order back instead of a second
 * charge. Reusing a key for a different request is refused rather than guessed at.
 */
async function placedBefore<T extends { requestHash?: string | null }>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: Model<any>,
  customerId: string,
  checkout: Checkout | undefined,
): Promise<Replayed<T> | null> {
  if (!checkout) return null
  const existing = await model.findOne({ customer: customerId, idempotencyKey: checkout.idempotencyKey }).lean<T>()
  if (!existing) return null
  if (existing.requestHash !== checkout.requestHash) {
    throw new AppError("This checkout was already used for a different order. Reload the page and try again.")
  }
  return Object.assign(existing, { replayed: true as const })
}

/** The family member as they are when the order is placed (see the order schemas in lib/models.ts). */
function snapshot(r: RecipientDoc) {
  return { recipientId: r._id, fullName: r.fullName, phone: r.phone ?? undefined, city: r.city, addressLine: r.addressLine, notes: r.notes || undefined }
}

async function ownedRecipient(customerId: string, recipientId: string) {
  const recipient = await Recipient.findOne({ _id: recipientId, owner: customerId }).lean<RecipientDoc>()
  if (!recipient) throw new AppError("Choose one of your saved family members.")
  return recipient
}

// ------------------------------------------------------------------ recipients

export async function saveRecipient(customerId: string, form: z.infer<typeof recipientSchema>, editing?: Editing) {
  const { birthdayMonth, birthdayDay, ...rest } = form
  if (Boolean(birthdayMonth) !== Boolean(birthdayDay)) throw new AppError("Choose both the day and the month of the birthday, or neither.")
  if (birthdayMonth && birthdayDay && birthdayDay > new Date(2024, birthdayMonth, 0).getDate()) throw new AppError("That birthday date doesn't exist.")
  const input = { ...rest, birthday: birthdayMonth && birthdayDay ? { month: birthdayMonth, day: birthdayDay } : undefined }
  if (editing) {
    // Versioned: an address fixed in one tab must not be undone by a stale form in another.
    const updated = await Recipient.findOneAndUpdate(
      { _id: editing.id, owner: customerId, ...atVersion(editing.version) },
      input.birthday ? nextVersion(input) : nextVersion(rest, { birthday: 1 }),
      { new: true },
    )
    if (updated) return updated
    if (!(await Recipient.exists({ _id: editing.id, owner: customerId }))) throw new AppError("Family member not found.")
    throw new ConflictError(CHANGED_ELSEWHERE("This family member", "Close this window and open it again"))
  }
  // A second click or a resent form would otherwise save the same person twice.
  if (await Recipient.exists({ owner: customerId, fullName: input.fullName, phone: input.phone })) {
    throw new AppError(`${input.fullName} is already in your family list.`)
  }
  const count = await Recipient.countDocuments({ owner: customerId })
  if (count >= 25) throw new AppError("You can save up to 25 family members.")
  return Recipient.create({ ...input, owner: customerId })
}

export async function deleteRecipient(customerId: string, recipientId: string) {
  // Orders keep their own snapshot, so removing a saved recipient never breaks history.
  const res = await Recipient.deleteOne({ _id: recipientId, owner: customerId })
  if (res.deletedCount === 0) throw new AppError("Family member not found.")
}

// ------------------------------------------------------------------ settling a payment

/** A payment's answer, as an order needs it. */
export type PaymentOutcome = { ok: boolean; reason?: string }

const outcomeOf = (result: { ok: true } | { ok: false; reason: string }): PaymentOutcome => (result.ok ? { ok: true } : { ok: false, reason: result.reason })

/** A compare-and-set move that lost: the order was moved meanwhile. Null tells the caller to read what it is now. */
async function unlessMoved<T>(move: Promise<T>): Promise<T | null> {
  try {
    return await move
  } catch (error) {
    if (error instanceof TransitionError && error.code === "stale_state") return null
    throw error
  }
}

/** Statuses an order waits in for its payment's answer. A late success also lifts one that was given up as failed. */
const AWAITING = ["awaiting_payment", "payment_failed"]

/**
 * The notices a paid order owes: support for a bill, the shop for a gift or booking.
 * Sent by an outbox consumer of the order's own `*.paid` / `booking.requested` event
 * (lib/services/outbox.ts), which is written in the same update as the status, so a
 * notice that fails to send is retried. `dedupeKey` makes a retry a no-op.
 */
export async function announcePaidOrder(kind: "bill" | "gift" | "booking", id: string, dedupeKey: string) {
  switch (kind) {
    case "bill": {
      const bill = await Bill.findById(id).lean<BillDoc>()
      if (!bill) return
      const name = bill.providerName ?? getBillProvider(bill.provider)?.name ?? bill.provider
      await notifyAdmins("Bill to settle", `${bill.reference}: ${format(money(bill.amountCents, currencyOf(bill)))} to ${name}.`, dedupeKey, "/admin/bills")
      return
    }
    case "gift": {
      const order = await GiftOrder.findById(id).lean<GiftOrderDoc>()
      const vendor = order && (await Vendor.findById(order.vendor).select("user").lean())
      if (!order || !vendor) return
      const item = order.items[0]
      await notify(vendor.user, "New gift order", `${order.reference}: ${item.name} × ${item.quantity} for delivery on ${formatDate(order.deliveryDate)} in ${order.recipient.city}.`, `/vendor/orders/${order._id}`, dedupeKey)
      return
    }
    case "booking": {
      const booking = await Booking.findById(id).lean<BookingDoc>()
      const vendor = booking && (await Vendor.findById(booking.vendor).select("user").lean())
      if (!booking || !vendor) return
      await notify(vendor.user, "New booking request", `${booking.reference}: ${booking.offeringTitle} on ${formatDate(booking.date)}, ${booking.timeSlot}, in ${booking.recipient.city}.`, `/vendor/bookings/${booking._id}`, dedupeKey)
      return
    }
  }
}

/**
 * Moves a bill on from its payment's answer. Used by checkout right after the charge,
 * and by the outbox consumer of payment events (lib/services/outbox.ts) when checkout
 * didn't get that far: a crash, or an answer that only came later. Compare-and-set, so
 * the two never both do it: the one that loses gets null. Who to tell is the outbox's
 * job (announcePaidOrder).
 */
export async function settleBillPayment(bill: BillDoc, outcome: PaymentOutcome, correlationId?: string) {
  if (!AWAITING.includes(bill.status) || (!outcome.ok && bill.status === "payment_failed")) return null
  const moved = await unlessMoved(
    transition({ model: Bill, machine: billMachine, doc: bill, to: outcome.ok ? "paid" : "payment_failed", actor: "system", note: outcome.ok ? undefined : outcome.reason, correlationId }),
  )
  if (moved && outcome.ok) await dispatchSoon(Bill, bill._id)
  return moved?.updated ?? null
}

/** The same for a gift order. Paying starts fulfilment in the same update, so the shop never sees an unpaid order. */
export async function settleGiftPayment(order: GiftOrderDoc, outcome: PaymentOutcome, correlationId?: string) {
  if (!AWAITING.includes(order.paymentStatus) || (!outcome.ok && order.paymentStatus === "payment_failed")) return null
  const moved = await unlessMoved(
    transition({
      model: GiftOrder,
      machine: giftPaymentMachine,
      field: "paymentStatus",
      doc: order,
      to: outcome.ok ? "paid" : "payment_failed",
      actor: "system",
      note: outcome.ok ? undefined : outcome.reason,
      correlationId,
      ...(outcome.ok && {
        set: { fulfilmentStatus: giftFulfilmentMachine.initial },
        alsoRecord: [{ machine: giftFulfilmentMachine, status: giftFulfilmentMachine.initial }],
      }),
    }),
  )
  if (moved && outcome.ok) await dispatchSoon(GiftOrder, order._id)
  return moved?.updated ?? null
}

/**
 * The same for a booking. A late success for a booking that was given up can fail if
 * its slot was taken meanwhile: that ConflictError is the caller's to handle.
 */
export async function settleBookingPayment(booking: BookingDoc, outcome: PaymentOutcome, correlationId?: string) {
  if (!AWAITING.includes(booking.status) || (!outcome.ok && booking.status === "payment_failed")) return null
  const moved = await unlessMoved(
    transition({ model: Booking, machine: bookingMachine, doc: booking, to: outcome.ok ? "requested" : "payment_failed", actor: "system", note: outcome.ok ? undefined : outcome.reason, correlationId }),
  )
  if (moved && outcome.ok) await dispatchSoon(Booking, booking._id)
  return moved?.updated ?? null
}

// ------------------------------------------------------------------ bills

export async function payBill(customerId: string, input: Pick<z.infer<typeof billSchema>, "recipientId" | "provider" | "accountNumber" | "period" | "amount"> & { otherProvider?: string }, opts: OrderOptions = {}) {
  assertCanPay(opts.source)
  const { recipientId, provider: providerId, accountNumber, period, amount: amountCents } = input
  // Only "Other provider" carries a name of its own; a listed provider is known by its id.
  const otherProvider = providerId === "other" ? input.otherProvider : undefined
  const checkout = checkoutOf("bill", { recipientId, providerId, otherProvider, accountNumber, period, amountCents }, opts)
  const earlier = await placedBefore<BillDoc>(Bill, customerId, checkout)
  if (earlier) return earlier
  const recipient = await ownedRecipient(customerId, input.recipientId)
  const provider = getBillProvider(input.provider)!
  // Utility bills in Kosovo are in euros.
  const amount = money(input.amount, DEFAULT_CURRENCY)
  const price = quoteBill(amount)
  await assertWalletCovers(customerId, opts, price.total)
  await assertOrderPace(customerId, opts)
  // One id for placing the order: its first events and the charge share it.
  const correlationId = newCorrelationId()
  const placed = await createOrReplay(
    () => Bill.create({
      reference: makeReference("BL"),
      customer: customerId,
      recipient: snapshot(recipient),
      provider: input.provider,
      providerName: otherProvider ?? provider.name,
      accountNumber: input.accountNumber,
      period: input.period,
      amountCents: amount.amount,
      ...quoteTotals(price),
      status: billMachine.initial,
      plan: opts.planId,
      ...checkout,
      events: [{ status: billMachine.initial, actor: opts.planId ? "system" : "customer", by: opts.planId ? undefined : customerId, correlationId }],
    }),
    () => placedBefore<BillDoc>(Bill, customerId, checkout),
  )
  if ("earlier" in placed) return placed.earlier
  const bill = placed.created

  const result = await charge(
    { kind: "bill", id: bill._id, reference: bill.reference, customer: bill.customer, description: `${otherProvider ?? provider.name} bill for ${recipient.fullName}` },
    price.total,
    opts.source,
    correlationId,
  )
  const settled = await settleBillPayment(bill.toObject() as BillDoc, outcomeOf(result), correlationId)
  // Null when the payment's outbox consumer settled it first; it also sent the notices.
  return settled ?? (await Bill.findById(bill._id).lean<BillDoc>())!
}

// ------------------------------------------------------------------ gifts

export async function placeGiftOrder(customerId: string, input: Pick<z.infer<typeof giftOrderSchema>, "productId" | "quantity" | "recipientId" | "deliveryDate" | "message">, opts: OrderOptions = {}) {
  assertCanPay(opts.source)
  const { productId, quantity, recipientId, deliveryDate, message } = input
  const checkout = checkoutOf("gift", { productId, quantity, recipientId, deliveryDate, message }, opts)
  const earlier = await placedBefore<GiftOrderDoc>(GiftOrder, customerId, checkout)
  if (earlier) return earlier
  const [recipient, product] = await Promise.all([
    ownedRecipient(customerId, input.recipientId),
    Product.findOne({ _id: input.productId, active: true }).lean(),
  ])
  if (!product) throw new AppError("This gift is no longer available.")
  const vendor = await Vendor.findOne({ _id: product.vendor, status: "approved", kind: "gifts" }).lean()
  if (!vendor) throw new AppError("This shop isn't taking orders right now.")
  if (!vendor.serviceCities.includes(recipient.city)) {
    throw new AppError(`${vendor.businessName} doesn't deliver to ${recipient.city}. Choose a shop that does.`)
  }

  const unitPrice = money(product.priceCents, currencyOf(product))
  const price = quoteGift({ name: product.name, unitPrice }, input.quantity)
  await assertWalletCovers(customerId, opts, price.total)
  await assertOrderPace(customerId, opts)
  // One id for placing the order: its first events and the charge share it.
  const correlationId = newCorrelationId()
  const placed = await createOrReplay(
    () => GiftOrder.create({
      reference: makeReference("GF"),
      customer: customerId,
      vendor: vendor._id,
      vendorName: vendor.businessName,
      recipient: snapshot(recipient),
      items: [
        {
          product: product._id,
          name: product.name,
          category: product.category,
          description: product.description || undefined,
          unitPriceCents: unitPrice.amount,
          quantity: input.quantity,
        },
      ],
      subtotalCents: price.subtotal.amount,
      ...quoteTotals(price),
      message: input.message,
      deliveryDate: input.deliveryDate,
      paymentStatus: giftPaymentMachine.initial,
      plan: opts.planId,
      ...checkout,
      events: [
        { status: giftPaymentMachine.initial, machine: giftPaymentMachine.key, actor: opts.planId ? "system" : "customer", by: opts.planId ? undefined : customerId, correlationId },
      ],
    }),
    () => placedBefore<GiftOrderDoc>(GiftOrder, customerId, checkout),
  )
  if ("earlier" in placed) return placed.earlier
  const order = placed.created

  const result = await charge(
    { kind: "gift", id: order._id, reference: order.reference, customer: order.customer, description: `${product.name} for ${recipient.fullName}` },
    price.total,
    opts.source,
    correlationId,
  )
  const settled = await settleGiftPayment(order.toObject() as GiftOrderDoc, outcomeOf(result), correlationId)
  // Null when the payment's outbox consumer settled it first; it also sent the notices.
  return settled ?? (await GiftOrder.findById(order._id).lean<GiftOrderDoc>())!
}

/**
 * Appends the reason recorded on the machine's latest event, so the customer hears why,
 * not just what. That machine's: a change may record others after it, such as the refund.
 */
function withReason(message: string, order: { events: Array<{ note?: string | null; machine?: string | null }> }, machine: { key: string }) {
  const reason = [...order.events].reverse().find((e) => e.machine === machine.key)?.note
  return reason ? `${message} Reason: ${reason}` : message
}

/** What the family hears at each step. Preparing and ready aren't worth a notification. */
const GIFT_MESSAGES: Partial<Record<FulfilmentStatus, string>> = {
  accepted: "The shop accepted your order and is preparing it.",
  dispatched: "Your gift is on its way.",
  delivered: "Your gift was delivered.",
  // The refund has its own notice once it has gone through (lib/services/refunds.ts).
  rejected: "The shop couldn't fulfil your order. You'll be refunded in full.",
  cancelled: "The order was cancelled. You'll be refunded in full.",
  exception: "There's a problem with your delivery. Our support team is on it and will keep you posted.",
}

/**
 * Moves a gift order to its next fulfilment step. `actor` decides which steps are
 * allowed; ownership is checked here. A step that refunds opens the refund in the same
 * update and tries it right away (lib/services/refunds.ts); once the money is back with
 * the customer, the payment becomes refunded.
 */
export async function updateGiftOrder(user: { id: string; role: Actor }, orderId: string, to: FulfilmentStatus, note?: string) {
  const order = await GiftOrder.findById(orderId).lean<GiftOrderDoc>()
  if (!order) throw new AppError(NOT_FOUND)
  await assertOrderAccess(user, order)
  if (!order.fulfilmentStatus) {
    throw new TransitionError("not_allowed", "This order hasn't been paid, so there's nothing to update yet.")
  }

  // The machine requires a delivery photo before "delivered" and the delivery day before
  // "out for delivery" (lib/domain/workflow.ts). Photos are only ever added and the date
  // never changes once paid, so reading them before the status update can't be raced.
  const facts = { delivery_proof: (order.proofPhotos?.length ?? 0) > 0, delivery_day: dayHasCome(order.deliveryDate, new Date()) }
  const step = await transition({
    model: GiftOrder,
    machine: giftFulfilmentMachine,
    field: "fulfilmentStatus",
    where: { paymentStatus: "paid" },
    doc: order,
    to,
    actor: user.role,
    by: user.id,
    note,
    facts,
  })
  const updated = step.refunds ? await refundNow<GiftOrderDoc>(GiftOrder, order._id) : step.updated
  if (to === "exception") {
    // Keyed by this move, so an order that goes into exception again alerts again.
    await notifyAdmins(
      `Problem with ${order.reference}`,
      withReason("A delivery needs support.", step.updated, giftFulfilmentMachine),
      `order-exception:${order._id}:${step.correlationId}`,
      `/admin/orders/${order._id}`,
    )
  }

  const message = GIFT_MESSAGES[to]
  if (message && user.role !== "customer") await notify(order.customer, `Gift ${order.reference}: ${humanize(to)}`, withReason(message, step.updated, giftFulfilmentMachine), `/gifts/orders/${order._id}`)
  if (user.role === "customer") {
    const vendor = await Vendor.findById(order.vendor).lean()
    if (vendor) await notify(vendor.user, `Order ${order.reference} cancelled`, "The customer cancelled this order before you accepted it.", `/vendor/orders/${order._id}`)
  }
  return updated
}

// ------------------------------------------------------------------ bookings

/** A duplicate key on the slot index means someone else holds the slot. */
export function isSlotTaken(error: unknown) {
  const e = error as { code?: number; message?: string; keyPattern?: Record<string, unknown> }
  return e?.code === 11000 && (e.message?.includes(BOOKING_SLOT_INDEX) || Boolean(e.keyPattern && "timeSlot" in e.keyPattern))
}

/**
 * Creates an order, unless a submission of the same checkout running at the same
 * moment got there first: the unique checkout index refuses the second, and the
 * order the first placed is returned instead. For a booking the slot index may be the
 * one that refuses it, so any failure is checked against the checkout.
 */
async function createOrReplay<D, E>(create: () => Promise<D>, earlier: () => Promise<E | null>): Promise<{ created: D } | { earlier: E }> {
  try {
    return { created: await create() }
  } catch (error) {
    const found = await earlier()
    if (found) return { earlier: found }
    throw error
  }
}

async function holdSlot<T>(create: () => Promise<T>) {
  try {
    return await create()
  } catch (error) {
    if (isSlotTaken(error)) throw new AppError("That time slot was just taken. Please pick another one.")
    throw error
  }
}

export async function requestBooking(customerId: string, input: Pick<z.infer<typeof bookingSchema>, "offeringId" | "recipientId" | "date" | "timeSlot" | "notes">, opts: OrderOptions = {}) {
  assertCanPay(opts.source)
  const { offeringId, recipientId, date: day, timeSlot, notes } = input
  const checkout = checkoutOf("booking", { offeringId, recipientId, date: day, timeSlot, notes }, opts)
  const earlier = await placedBefore<BookingDoc>(Booking, customerId, checkout)
  if (earlier) return earlier
  const [recipient, offering] = await Promise.all([
    ownedRecipient(customerId, input.recipientId),
    Offering.findOne({ _id: input.offeringId, active: true }).lean(),
  ])
  if (!offering) throw new AppError("This service is no longer available.")
  const vendor = await Vendor.findOne({ _id: offering.vendor, status: "approved", kind: "services" }).lean()
  if (!vendor) throw new AppError("This provider isn't taking bookings right now.")
  if (!vendor.serviceCities.includes(recipient.city)) {
    throw new AppError(`${vendor.businessName} doesn't work in ${recipient.city}. Choose a provider that does.`)
  }
  // The same Kosovo day must always be stored the same way for the slot index to see a clash.
  const date = kosovoDay(input.date)

  const price = quoteBooking({ title: offering.title, price: money(offering.priceCents, currencyOf(offering)) })
  await assertWalletCovers(customerId, opts, price.total)
  await assertOrderPace(customerId, opts)
  // One id for placing the order: its first events and the charge share it.
  const correlationId = newCorrelationId()
  // Created before charging, so the slot is held while the payment runs. The unique
  // index refuses a second open booking for the slot, however close together they come.
  const placed = await createOrReplay(
    () => holdSlot(() => Booking.create({
      reference: makeReference("BK"),
      customer: customerId,
      vendor: vendor._id,
      vendorName: vendor.businessName,
      offering: offering._id,
      offeringTitle: offering.title,
      offeringDescription: offering.description || undefined,
      category: offering.category,
      recipient: snapshot(recipient),
      date,
      timeSlot: input.timeSlot,
      notes: input.notes,
      priceCents: price.subtotal.amount,
      ...quoteTotals(price),
      status: bookingMachine.initial,
      plan: opts.planId,
      ...checkout,
      events: [{ status: bookingMachine.initial, actor: opts.planId ? "system" : "customer", by: opts.planId ? undefined : customerId, correlationId }],
    })),
    () => placedBefore<BookingDoc>(Booking, customerId, checkout),
  )
  if ("earlier" in placed) return placed.earlier
  const booking = placed.created

  const result = await charge(
    { kind: "booking", id: booking._id, reference: booking.reference, customer: booking.customer, description: `${offering.title} for ${recipient.fullName}` },
    price.total,
    opts.source,
    correlationId,
  )
  const settled = await settleBookingPayment(booking.toObject() as BookingDoc, outcomeOf(result), correlationId)
  // Null when the payment's outbox consumer settled it first; it also sent the notices.
  return settled ?? (await Booking.findById(booking._id).lean<BookingDoc>())!
}

const BOOKING_MESSAGES: Partial<Record<BookingStatus, string>> = {
  confirmed: "The provider confirmed your booking.",
  in_progress: "The provider has started the job.",
  completed: "The job is done. Leave a review to help other families.",
  declined: "The provider can't take this booking. You'll be refunded in full.",
  cancelled: "The booking was cancelled. You'll be refunded in full.",
}

export async function updateBooking(user: { id: string; role: Actor }, bookingId: string, to: BookingStatus, note?: string) {
  const booking = await Booking.findById(bookingId).lean<BookingDoc>()
  if (!booking) throw new AppError(NOT_FOUND)
  await assertOrderAccess(user, booking)

  // A job can only start on the day of the visit (lib/domain/workflow.ts).
  const facts = { visit_day: dayHasCome(booking.date, new Date()) }
  const step = await transition({ model: Booking, machine: bookingMachine, doc: booking, to, actor: user.role, by: user.id, note, facts })
  const updated = step.refunds ? await refundNow<BookingDoc>(Booking, booking._id) : step.updated

  const message = BOOKING_MESSAGES[to]
  if (message && user.role !== "customer") await notify(booking.customer, `Booking ${booking.reference}: ${humanize(to)}`, withReason(message, step.updated, bookingMachine), `/services/bookings/${booking._id}`)
  if (user.role === "customer") {
    const vendor = await Vendor.findById(booking.vendor).lean()
    if (vendor) await notify(vendor.user, `Booking ${booking.reference} cancelled`, "The customer cancelled this booking.", `/vendor/bookings/${booking._id}`)
  }
  return updated
}

export async function reviewBooking(customerId: string, input: z.infer<typeof reviewSchema>) {
  const updated = await Booking.findOneAndUpdate(
    { _id: input.bookingId, customer: customerId, status: "completed", "review.rating": { $exists: false } },
    { $set: { review: { rating: input.rating, comment: input.comment, createdAt: new Date() } } },
    { new: true },
  ).lean<BookingDoc>()
  if (!updated) throw new AppError("You can review a booking once, after it's completed.")

  // Recompute from source data rather than incrementing, so the average can't drift.
  const [stats] = await Booking.aggregate<{ avg: number; count: number }>([
    { $match: { vendor: updated.vendor, "review.rating": { $exists: true } } },
    { $group: { _id: null, avg: { $avg: "$review.rating" }, count: { $sum: 1 } } },
  ])
  // Reviews are never removed, so a newer count is always at least as large. Only
  // write if ours isn't older than what's stored: of two reviews landing at once,
  // the run that saw both must not be overwritten by the one that saw one.
  const count = stats?.count ?? 0
  await Vendor.updateOne(
    { _id: updated.vendor, $or: [{ ratingCount: { $lte: count } }, { ratingCount: { $exists: false } }] },
    { $set: { ratingAverage: Math.round((stats?.avg ?? 0) * 10) / 10, ratingCount: count } },
  )
  const vendor = await Vendor.findById(updated.vendor).select("user").lean()
  if (vendor) await notify(vendor.user, "New review", `${input.rating}★ for ${updated.offeringTitle} (${updated.reference}).`, `/vendor/bookings/${updated._id}`)
  return updated
}

// ------------------------------------------------------------------ access

/** Shown for missing ids and for other people's ids alike, so ids can't be probed. */
export const NOT_FOUND = "Not found."

/**
 * Who may see or act on an order: the customer who placed it, the shop it was placed
 * with, and admins. A shop that isn't approved keeps read access to its history but
 * can't act on orders ("write"); support takes them over.
 */
export async function assertOrderAccess(user: { id: string; role: Actor }, order: { customer: Types.ObjectId; vendor: Types.ObjectId }, mode: "read" | "write" = "write") {
  if (user.role === "admin") return
  if (user.role === "customer" && order.customer.equals(oid(user.id))) return
  if (user.role === "vendor") {
    const vendor = await Vendor.findOne({ user: user.id }).select("_id status").lean()
    if (vendor && order.vendor.equals(vendor._id)) {
      if (mode === "write" && vendor.status !== "approved") throw new AppError("Your business is suspended, so you can't update orders. Contact support.")
      return
    }
  }
  throw new AppError(NOT_FOUND)
}
