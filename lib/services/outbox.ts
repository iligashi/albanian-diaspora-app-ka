import "server-only"
import { retryDelayMs } from "../domain/outbox"
import { Bill, Booking, GiftOrder, OutboxEvent, PaymentAttempt, User, type BillDoc, type BookingDoc, type GiftOrderDoc, type OutboxEventDoc } from "../models"
import { ConflictError, notify } from "./core"
import { announcePaidOrder, settleBillPayment, settleBookingPayment, settleGiftPayment, type PaymentOutcome } from "./orders"
import { rewardReferral } from "./wallet"
import { relayAllOutboxes } from "./outbox-relay"

/**
 * Consumers of outbox events (task 23; roadmap §6.1, stage 1). Each event is handled
 * by every consumer registered for its type, and each consumer that finished is
 * recorded on the event, so a retry runs only the ones still owed. Consumers must
 * also be safe to run twice: until task 24's leased worker, two runs can overlap.
 */
type Outcome = "done" | { later: Date }
type Consumer = { name: string; types: readonly string[]; handle(event: OutboxEventDoc, now: Date): Promise<Outcome> }

/** Handling attempts before an event is left to support. */
export const MAX_OUTBOX_ATTEMPTS = 8

/**
 * Checkout settles its own order within seconds of the charge. The consumer waits
 * this long so it only steps in when checkout didn't: it stopped part way, or the
 * answer came later (a webhook, a late reply).
 */
export const SETTLE_AFTER_MS = 2 * 60_000

async function notifyAdmins(title: string, body: string, href = "/admin") {
  const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
  await Promise.all(admins.map((a) => notify(a._id, title, body, href)))
}

/** Moves an order on from its payment's answer, if checkout didn't (lib/services/orders.ts). */
const settleOrderOnPayment: Consumer = {
  name: "orders.settle-payment",
  types: ["payment.succeeded", "payment.failed"],
  async handle(event, now) {
    const wait = new Date(event.occurredAt).getTime() + SETTLE_AFTER_MS
    if (wait > now.getTime()) return { later: new Date(wait) }
    const data = event.data as { subjectKind?: string; subjectId?: string; subjectReference?: string; reason?: string | null }
    const outcome: PaymentOutcome = event.type === "payment.succeeded" ? { ok: true } : { ok: false, reason: data.reason ?? "Payment failed" }
    try {
      switch (data.subjectKind) {
        case "bill": {
          const bill = await Bill.findById(data.subjectId).lean<BillDoc>()
          if (bill) await settleBillPayment(bill, outcome, event.correlationId)
          break
        }
        case "gift": {
          const order = await GiftOrder.findById(data.subjectId).lean<GiftOrderDoc>()
          if (order) await settleGiftPayment(order, outcome, event.correlationId)
          break
        }
        case "booking": {
          const booking = await Booking.findById(data.subjectId).lean<BookingDoc>()
          if (booking) await settleBookingPayment(booking, outcome, event.correlationId)
          break
        }
      }
    } catch (error) {
      // Paid for a booking whose slot went to someone else meanwhile: a person decides (usually a refund).
      if (!(error instanceof ConflictError)) throw error
      await notifyAdmins(`Refund ${data.subjectReference}?`, `A payment for ${data.subjectReference} succeeded after the booking was given up, and its slot has been taken since. Check with the customer and refund.`)
    }
    return "done"
  },
}

/** The facts that make an order someone's to act on, and the order kind each belongs to. */
const PAID_ORDER_FACTS = { "bill.paid": "bill", "gift_order.paid": "gift", "booking.requested": "booking" } as const

/**
 * Tells whoever acts next about a paid order: the shop, or support for a bill. Driven by
 * the order's own event, written with its status, so the notice can't be lost to a
 * crash after the status write; keyed by event, so a retry can't send it twice.
 */
const announcePaidOrders: Consumer = {
  name: "orders.announce-paid",
  types: Object.keys(PAID_ORDER_FACTS),
  async handle(event) {
    const kind = PAID_ORDER_FACTS[event.type as keyof typeof PAID_ORDER_FACTS]
    await announcePaidOrder(kind, event.aggregate!.id, `${event._id}:orders.announce-paid`)
    return "done"
  },
}

/**
 * Pays a referral reward the payment earns (lib/services/wallet.ts): the customer's first
 * successful payment, if they joined with an invite. Retried with the event until it's paid.
 */
const rewardReferrals: Consumer = {
  name: "wallet.reward-referral",
  types: ["payment.succeeded"],
  async handle(event) {
    const attempt = await PaymentAttempt.findById(event.aggregate!.id).select("customer").lean()
    if (attempt) await rewardReferral(attempt.customer)
    return "done"
  },
}

const CONSUMERS: readonly Consumer[] = [settleOrderOnPayment, announcePaidOrders, rewardReferrals]

function consumersOf(type: string) {
  return CONSUMERS.filter((c) => c.types.includes(type))
}

/**
 * Runs the consumers still owed for one event. Consumers are independent: one waiting
 * for its time, or failing, doesn't hold up the others. An error backs the event off
 * (retryDelayMs) and, after MAX_OUTBOX_ATTEMPTS, marks it failed and alerts support.
 * The event is done when every consumer has finished.
 */
export async function dispatchOutboxEvent(event: OutboxEventDoc, now = new Date()) {
  let wakeAt: Date | undefined
  const errors: string[] = []
  for (const consumer of consumersOf(event.type)) {
    if (event.consumed.includes(consumer.name)) continue
    try {
      const outcome = await consumer.handle(event, now)
      if (outcome === "done") await OutboxEvent.updateOne({ _id: event._id }, { $addToSet: { consumed: consumer.name } })
      else if (!wakeAt || outcome.later < wakeAt) wakeAt = outcome.later
    } catch (error) {
      errors.push(`${consumer.name}: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}`)
    }
  }
  if (errors.length) {
    const attempts = event.attempts + 1
    const failed = attempts >= MAX_OUTBOX_ATTEMPTS
    const retryAt = new Date(now.getTime() + retryDelayMs(attempts))
    // A consumer that only waits isn't kept waiting longer by another one's backoff.
    const nextAttemptAt = wakeAt && wakeAt < retryAt ? wakeAt : retryAt
    await OutboxEvent.updateOne({ _id: event._id }, { $set: { attempts, lastError: errors.join("; "), nextAttemptAt, ...(failed && { status: "failed" }) } })
    return failed ? "failed" : "retrying"
  }
  if (wakeAt) {
    await OutboxEvent.updateOne({ _id: event._id }, { $set: { nextAttemptAt: wakeAt } })
    return "waiting"
  }
  await OutboxEvent.updateOne({ _id: event._id, status: "pending" }, { $set: { status: "done", completedAt: now }, $unset: { lastError: 1 } })
  return "done"
}

/**
 * Handles one order's pending events now (they're relayed right after the write that
 * made them). Used after checkout settles an order, so its notices don't wait for the
 * scheduled job; anything that fails here is left pending and retried there.
 */
export async function dispatchEventsOf(aggregateId: string, now = new Date()) {
  const pending = await OutboxEvent.find({ "aggregate.id": aggregateId, status: "pending", nextAttemptAt: { $lte: now } }).sort({ occurredAt: 1 }).lean<OutboxEventDoc[]>()
  for (const event of pending) await dispatchOutboxEvent(event, now)
}

/**
 * Relays every outbox, then handles events that are due, oldest first. Run from the
 * scheduled job; task 24 replaces this loop with a worker that claims events with leases.
 */
export async function runOutbox(now = new Date(), limit = 200) {
  const relayed = await relayAllOutboxes()
  const due = await OutboxEvent.find({ status: "pending", nextAttemptAt: { $lte: now } }).sort({ nextAttemptAt: 1 }).limit(limit).lean<OutboxEventDoc[]>()
  const summary = { relayed, done: 0, waiting: 0, retrying: 0, failed: 0 }
  for (const event of due) summary[await dispatchOutboxEvent(event, now)]++

  // Support hears of each event that ran out of attempts, once; an alert that fails to send goes out next run.
  for (const event of await OutboxEvent.find({ status: "failed", alertedAt: { $exists: false } }).lean<OutboxEventDoc[]>()) {
    await notifyAdmins(`Check event ${event.type}`, `Event ${event._id} for ${event.aggregate?.type} ${event.aggregate?.id} failed ${event.attempts} times: ${event.lastError ?? "no error recorded"}`)
    await OutboxEvent.updateOne({ _id: event._id, alertedAt: { $exists: false } }, { $set: { alertedAt: now } })
  }
  return summary
}
