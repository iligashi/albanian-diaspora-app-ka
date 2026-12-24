import "server-only"
import { randomUUID } from "node:crypto"
import { clockFrom, holdLease, type Clock } from "../domain/leases"
import { retryDelayMs } from "../domain/outbox"
import { Bill, Booking, GiftOrder, OutboxEvent, PaymentAttempt, type BillDoc, type BookingDoc, type GiftOrderDoc, type OutboxEventDoc } from "../models"
import { ConflictError, notifyAdmins } from "./core"
import { announceReleasedHold } from "./booking-holds"
import { announcePaidOrder, settleBillPayment, settleBookingPayment, settleGiftPayment, type PaymentOutcome } from "./orders"
import { refundKindOf, REFUND_REQUESTED, tryRefund } from "./refunds"
import { announceOrderAssignment } from "./order-owners"
import { announceAssignment, announceSupportMessage } from "./support"
import { rewardReferral } from "./wallet"
import { relayAllOutboxes } from "./outbox-relay"
import { log } from "../log"

/**
 * Consumers of outbox events (task 23; roadmap §6.1, stage 1). Each event is handled
 * by every consumer registered for its type, and each consumer that finished is
 * recorded on the event, so a retry runs only the ones still owed. One worker at a time
 * handles an event (task 24, below), but consumers must still be safe to run twice: a
 * worker can stop after a consumer finished and before that was recorded.
 */
type Outcome = "done" | { later: Date }
type Consumer = { name: string; types: readonly string[]; handle(event: OutboxEventDoc, now: Date): Promise<Outcome> }

/**
 * Checkout settles its own order within seconds of the charge. The consumer waits
 * this long so it only steps in when checkout didn't: it stopped part way, or the
 * answer came later (a webhook, a late reply).
 */
export const SETTLE_AFTER_MS = 2 * 60_000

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
      await notifyAdmins(
        `Refund ${data.subjectReference}?`,
        `A payment for ${data.subjectReference} succeeded after the booking was given up, and its slot has been taken since. Check with the customer and refund.`,
        `late-payment:${event._id}`,
      )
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

/**
 * Tries an order's open refund (lib/services/refunds.ts, task 25). A failed try is
 * thrown, so the worker retries it with backoff; the refund itself decides when its
 * tries have run out, and then fails rather than throwing.
 */
const settleRefunds: Consumer = {
  name: "payments.settle-refund",
  types: REFUND_REQUESTED,
  async handle(event) {
    const tried = await tryRefund(refundKindOf(event.aggregate!.type), event.aggregate!.id)
    if (tried.status === "refund_pending") throw new Error(`The refund didn't go through: ${tried.error ?? "no answer yet"}`)
    return "done"
  },
}

/**
 * Tells the customer, and support if the payment is unknown, about a booking whose slot
 * the scheduled job released (lib/services/booking-holds.ts, DC-009). Other payment
 * failures happen in checkout, where the customer sees the answer, so they're skipped.
 */
const announceReleasedHolds: Consumer = {
  name: "bookings.announce-released-hold",
  types: ["booking.payment_failed"],
  async handle(event) {
    const data = event.data as { releasedHold?: boolean; paymentUnknown?: boolean }
    if (data.releasedHold) await announceReleasedHold(event.aggregate!.id, data.paymentUnknown === true)
    return "done"
  },
}

/**
 * Tells admins about a message from the help page, and a signed-in sender that it
 * arrived (lib/services/support.ts). A failed try is retried with backoff, and if every
 * try fails, support is alerted like for any failed event.
 */
const announceSupportMessages: Consumer = {
  name: "support.announce-message",
  types: ["support_message.received"],
  async handle(event) {
    await announceSupportMessage(event.aggregate!.id)
    return "done"
  },
}

/** Tells an admin that another one gave them a support message (lib/services/support.ts). */
const announceAssignments: Consumer = {
  name: "support.announce-assignment",
  types: ["support_message.assigned"],
  async handle(event) {
    const { to } = event.data as { to: string }
    await announceAssignment(event.aggregate!.id, to, event._id)
    return "done"
  },
}

/** Tells an admin that another one gave them a gift order (lib/services/order-owners.ts). */
const announceOrderAssignments: Consumer = {
  name: "orders.announce-assignment",
  types: ["gift_order.assigned"],
  async handle(event) {
    const { to } = event.data as { to: string }
    await announceOrderAssignment(event.aggregate!.id, to, event._id)
    return "done"
  },
}

const CONSUMERS: readonly Consumer[] = [settleOrderOnPayment, announcePaidOrders, rewardReferrals, settleRefunds, announceReleasedHolds, announceSupportMessages, announceAssignments, announceOrderAssignments]

function consumersOf(type: string) {
  return CONSUMERS.filter((c) => c.types.includes(type))
}

// ------------------------------------------------------------------ the worker

/** Tries (failed, or stopped part way) before an event is failed and left to support. */
export const MAX_OUTBOX_ATTEMPTS = 8
/**
 * How long a claim on an event lasts. The worker holding it renews it as it goes
 * (holdLease), so it only runs out when that worker stopped: a crash or a timeout.
 * The scheduled job then counts that try, and the event is tried again.
 */
export const OUTBOX_LEASE_MS = 60_000
const STOPPED = "The last try stopped part way (a crash or a timeout)"

/** What became of a claimed event. */
type DispatchOutcome = "done" | "waiting" | "retrying" | "failed"

/**
 * Claims a pending event whose time has come, atomically: it becomes `processing` under
 * a lease, with a token naming this claim. Renewing the lease and recording the outcome
 * are conditional on the token, so a worker whose try was given up as stopped can't
 * overwrite what came after. Unlike a provider event's, a claim here isn't a try: a
 * consumer may only wait for its time (settleOrderOnPayment), and that fails nothing.
 */
function claimEvent(now: Date, leaseMs: number, which: Record<string, unknown> = {}, oldestBy: "nextAttemptAt" | "occurredAt" = "nextAttemptAt") {
  return OutboxEvent.findOneAndUpdate(
    { ...which, status: "pending", nextAttemptAt: { $lte: now } },
    { $set: { status: "processing", leaseUntil: new Date(now.getTime() + leaseMs), leaseToken: randomUUID() } },
    { new: true, sort: { [oldestBy]: 1 } },
  ).lean<OutboxEventDoc>()
}

/**
 * Records what became of a claim and gives up its lease, if the claim still holds the
 * event (and matches `also`). False otherwise: its try was given up as stopped, and
 * what came after stands.
 */
async function release(held: OutboxEventDoc, update: { $set: Record<string, unknown>; $unset?: Record<string, 1>; $inc?: Record<string, number> }, also: Record<string, unknown> = {}) {
  const { matchedCount } = await OutboxEvent.updateOne(
    { _id: held._id, status: "processing", leaseToken: held.leaseToken, ...also },
    { ...update, $unset: { leaseUntil: 1, leaseToken: 1, ...update.$unset } },
  )
  return matchedCount === 1
}

/** Runs the consumers still owed. One waiting for its time, or failing, doesn't hold up the others. */
async function runConsumers(event: OutboxEventDoc, clock: Clock) {
  let wakeAt: Date | undefined
  const errors: string[] = []
  for (const consumer of consumersOf(event.type)) {
    if (event.consumed.includes(consumer.name)) continue
    try {
      const outcome = await consumer.handle(event, clock())
      // Recorded even if this claim was given up meanwhile: the consumer did finish.
      if (outcome === "done") await OutboxEvent.updateOne({ _id: event._id }, { $addToSet: { consumed: consumer.name } })
      else if (!wakeAt || outcome.later < wakeAt) wakeAt = outcome.later
    } catch (error) {
      errors.push(`${consumer.name}: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}`)
    }
  }
  return { wakeAt, errors }
}

/**
 * Counts a try that failed (or stopped): the event is tried again after a backoff
 * (retryDelayMs) counted from the failure, or, out of tries, it fails and support is
 * told. A consumer that only waits isn't kept waiting longer by another one's backoff.
 * Null when the claim no longer holds the event.
 */
async function failTry(held: OutboxEventDoc, error: string, now: Date, { wakeAt, also }: { wakeAt?: Date; also?: Record<string, unknown> } = {}) {
  const attempts = held.attempts + 1
  const outOfTries = attempts >= MAX_OUTBOX_ATTEMPTS
  const retryAt = new Date(now.getTime() + retryDelayMs(attempts))
  const set = outOfTries ? { status: "failed", lastError: error } : { status: "pending", lastError: error, nextAttemptAt: wakeAt && wakeAt < retryAt ? wakeAt : retryAt }
  if (!(await release(held, { $set: set, $inc: { attempts: 1 } }, also))) return null
  if (outOfTries) await alertFailedOrLeave({ ...held, attempts, lastError: error })
  return outOfTries ? "failed" : "retrying"
}

/**
 * Handles a claimed event under its lease and records what became of it: done when
 * every consumer has finished, waiting when one asked to wait, else a failed try
 * (failTry). Null when the try ran past its lease and was given up as stopped.
 */
async function handleClaimed(held: OutboxEventDoc, clock: Clock, leaseMs: number): Promise<DispatchOutcome | null> {
  const { wakeAt, errors } = await holdLease(
    {
      ms: leaseMs,
      of: `outbox event ${held._id}`,
      renew: () => OutboxEvent.updateOne({ _id: held._id, status: "processing", leaseToken: held.leaseToken }, { $max: { leaseUntil: new Date(clock().getTime() + leaseMs) } }),
    },
    () => runConsumers(held, clock),
  )
  let outcome: DispatchOutcome | null
  if (errors.length) outcome = await failTry(held, errors.join("; "), clock(), { wakeAt })
  else if (wakeAt) outcome = (await release(held, { $set: { status: "pending", nextAttemptAt: wakeAt } })) ? "waiting" : null
  else outcome = (await release(held, { $set: { status: "done", completedAt: clock() }, $unset: { lastError: 1 } })) ? "done" : null
  if (!outcome) log.warn("outbox", "a try ran past its lease and was given up as stopped, so its outcome isn't recorded", { event: held._id })
  return outcome
}

/**
 * Handles one event now, unless it isn't due or another worker holds it (null). `now`
 * and `leaseMs` (OUTBOX_LEASE_MS) are there for tests, to stand in for time passing.
 */
export async function processOutboxEvent(eventId: string, { now = new Date(), leaseMs = OUTBOX_LEASE_MS }: { now?: Date; leaseMs?: number } = {}) {
  const clock = clockFrom(now)
  const held = await claimEvent(clock(), leaseMs, { _id: eventId })
  return held ? handleClaimed(held, clock, leaseMs) : null
}

/**
 * Handles one aggregate's due events now, oldest first (they're relayed right after the
 * write that made them). Used after checkout settles an order, so its notices don't wait
 * for the scheduled job. An event another worker holds is left to it, and anything that
 * fails here is retried there.
 */
export async function dispatchEventsOf(aggregate: { type: string; id: string }, now = new Date(), limit = 20) {
  const clock = clockFrom(now)
  for (let claimed = 0; claimed < limit; claimed++) {
    const held = await claimEvent(clock(), OUTBOX_LEASE_MS, { "aggregate.type": aggregate.type, "aggregate.id": aggregate.id }, "occurredAt")
    if (!held) return
    await handleClaimed(held, clock, OUTBOX_LEASE_MS)
  }
}

/**
 * The scheduled job's pass over the outbox: relays every outbox, counts the tries of
 * workers that stopped part way (their lease ran out), then claims and handles due
 * events one at a time, oldest first, and tells support of failed ones not yet told.
 * Running it twice at once is safe: each event is handled by one worker at a time.
 */
export async function runOutbox(now = new Date(), limit = 200) {
  const clock = clockFrom(now)
  const relayed = await relayAllOutboxes()
  const summary = { relayed, stopped: 0, done: 0, waiting: 0, retrying: 0, failed: 0 }

  // Only a lease that ran out unrenewed: a worker still going renews its own.
  const stopped = await OutboxEvent.find({ status: "processing", leaseUntil: { $lte: clock() } }).limit(limit).lean<OutboxEventDoc[]>()
  for (const event of stopped) {
    const at = clock()
    const outcome = await failTry(event, STOPPED, at, { also: { leaseUntil: { $lte: at } } })
    if (outcome) summary.stopped++
    if (outcome === "failed") summary.failed++
  }

  for (let claimed = 0; claimed < limit; claimed++) {
    const held = await claimEvent(clock(), OUTBOX_LEASE_MS)
    if (!held) break
    try {
      const outcome = await handleClaimed(held, clock, OUTBOX_LEASE_MS)
      if (outcome) summary[outcome]++
    } catch (error) {
      log.error("outbox", "handling an event stopped part way; once its lease runs out, a later run counts the try and retries it", { event: held._id, error })
    }
  }

  // Alerts are tracked apart from the status, so one that failed to send goes out on the next run.
  for (const event of await OutboxEvent.find({ status: "failed", alertedAt: { $exists: false } }).limit(limit).lean<OutboxEventDoc[]>()) await alertFailedOrLeave(event)
  return summary
}

type FailedEvent = Pick<OutboxEventDoc, "_id" | "type" | "aggregate" | "attempts" | "lastError">

/** Tells support an event failed, then marks it told. Keyed by event, so a retry or a concurrent run can't repeat it. */
async function alertFailed(event: FailedEvent) {
  await notifyAdmins(
    `Check event ${event.type}`,
    `Event ${event._id} for ${event.aggregate?.type} ${event.aggregate?.id} gave up after ${event.attempts} tries: ${event.lastError ?? "no error recorded"}`,
    `outbox-event:${event._id}`,
  )
  await OutboxEvent.updateOne({ _id: event._id, alertedAt: { $exists: false } }, { $set: { alertedAt: new Date() } })
}

/** The same, best effort: an alert that fails to send is left to the scheduled job, so it can't change the outcome. */
async function alertFailedOrLeave(event: FailedEvent) {
  await alertFailed(event).catch((error: unknown) => log.error("outbox", "couldn't alert support about a failed event; the scheduled job will", { event: event._id, error }))
}
