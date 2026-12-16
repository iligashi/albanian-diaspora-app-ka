import "server-only"
import { randomUUID } from "node:crypto"
import type { Model, Types } from "mongoose"
import { assertTransition, refundMachine, TransitionError, type Actor, type GuardFacts } from "../domain/workflow"
import { Notification, PaymentAttempt, Transaction, User, type PaymentAttemptDoc, type SubjectKind } from "../models"
import { CARD_PAYMENTS_UNAVAILABLE } from "../domain/card-payments"
import { aggregateName, newEvent, paymentEventType } from "../domain/outbox"
import { refundOwed } from "../domain/refunds"
import { dispatchSoon, relaySoon } from "./outbox-relay"
import { DEFAULT_CURRENCY, isPositive, money, type Currency, type Money } from "../domain/money"
import { cardPayments, paymentProvider } from "../payments"

/** An error whose message is safe to show to the user. */
export class AppError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AppError"
  }
}

/**
 * A write was refused because the record changed since the person loaded it (another
 * tab, device or person). Shown like any AppError, plus the `stale_state` code.
 */
/** A sensitive action needs a fresh two-step code first (lib/auth/session.ts requireStepUp). */
export class StepUpRequired extends AppError {
  constructor() {
    super("Confirm it's you with a code from your authenticator app, then try again.")
    this.name = "StepUpRequired"
  }
}

export class ConflictError extends AppError {
  readonly code = "stale_state" as const
  constructor(message: string) {
    super(message)
    this.name = "ConflictError"
  }
}

/** The record a form edits and the version it was opened with. */
export type Editing = { id: string; version: number }

/** Filter for a record still at the version a form was opened with. Records from before versions existed count as 0. */
export function atVersion(version: number) {
  return { version: version === 0 ? { $in: [0, null] } : version }
}

/** The update half of a versioned save: the new values, and the next version. */
export function nextVersion(set: Record<string, unknown>, unset?: Record<string, 1>) {
  return { $set: set, $inc: { version: 1 }, ...(unset ? { $unset: unset } : {}) }
}

/** Message for a versioned save that lost to a newer one. */
export const CHANGED_ELSEWHERE = (what: string, reopen: string) =>
  `${what} was changed somewhere else (another tab, device or person) since you opened it, so your changes weren't saved. ${reopen} to see the latest version.`

/**
 * Sends an in-app notification. With a `dedupeKey`, sending it again (a retried
 * outbox consumer, a scheduled run overlapping another) is a no-op, so nobody is
 * notified twice. Returns whether this call sent it.
 */
export async function notify(userId: Types.ObjectId | string, title: string, body: string, href?: string, dedupeKey?: string) {
  try {
    await Notification.create({ user: userId, title, body, href, dedupeKey })
    return true
  } catch (error) {
    if (!(dedupeKey && (error as { code?: number }).code === 11000)) throw error
    return false
  }
}

/**
 * Tells every active admin. Keyed: each admin gets one notice per key, however often
 * it's sent, so concurrent runs and retries after a stop can't repeat an alert.
 */
export async function notifyAdmins(title: string, body: string, key: string, href = "/admin") {
  const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
  await Promise.all(admins.map((a) => notify(a._id, title, body, href, `${key}:${a._id}`)))
}

type Subject = { kind: SubjectKind; id: Types.ObjectId; reference: string; description: string; customer: Types.ObjectId }

/** How the customer pays: their card (through the payment provider) or a wallet they belong to. */
export type PaymentSource = { type: "card" } | { type: "wallet"; walletId: string }

export function parsePaymentSource(value: string | undefined): PaymentSource {
  if (!value || value === "card") return { type: "card" }
  if (!/^[a-f\d]{24}$/i.test(value)) throw new AppError("Choose how you want to pay.")
  return { type: "wallet", walletId: value }
}

/**
 * Refuses before anything is created when the card can't be charged, so no order is
 * left behind in a failed state. The provider refuses too, as a second line.
 */
export function assertCanPay(source: PaymentSource = { type: "card" }) {
  if (source.type === "card" && cardPayments() === "unavailable") throw new AppError(CARD_PAYMENTS_UNAVAILABLE)
}

/** Currency of a stored money record. Records written before currencies were stored are in the default (EUR). */
export function currencyOf(record: { currency?: string | null }): Currency {
  return (record.currency as Currency | undefined) ?? DEFAULT_CURRENCY
}

/** A new id for one operation (placing an order, cancelling it), shared by its events and ledger entries. */
export const newCorrelationId = () => randomUUID()

export type Outcome = { ok: true; providerReference: string } | { ok: false; reason: string }

/** A fresh key for one payment attempt, sent to the provider so a retry of it can't move money twice. */
const newAttemptKey = () => `pa_${randomUUID().replace(/-/g, "")}`

/**
 * Writes an attempt's outcome to the `Transaction` ledger. Safe to repeat: the entry
 * is unique per attempt, so the scheduled job can write ones a crash left out.
 */
export async function recordAttemptInLedger(attempt: PaymentAttemptDoc) {
  if (attempt.status !== "succeeded" && attempt.status !== "failed") return
  // Already in the ledger: nothing to write. The unique index on `attempt` covers two writers at once.
  if (await Transaction.exists({ attempt: attempt._id })) return
  try {
    await Transaction.create({
      customer: attempt.customer,
      subjectKind: attempt.subjectKind,
      subjectId: attempt.subjectId,
      subjectReference: attempt.subjectReference,
      correlationId: attempt.correlationId,
      description: attempt.description,
      type: attempt.type,
      amountCents: attempt.amountCents,
      currency: currencyOf(attempt),
      provider: attempt.provider,
      providerReference: attempt.providerReference,
      wallet: attempt.wallet,
      status: attempt.status,
      failureReason: attempt.failureReason,
      attempt: attempt._id,
    })
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error // already in the ledger
  }
}

/**
 * Gives an attempt the provider's answer, then writes it to the ledger. The answer is
 * stored first: it's the fact the ledger entry is rebuilt from if a crash comes in
 * between. A late answer, arriving after the scheduled job gave up and marked the
 * attempt `unknown`, still counts: the provider's word settles it. The ledger is
 * always written from what was stored, never from an answer that wasn't.
 */
export async function completeAttempt(attempt: PaymentAttemptDoc, result: Outcome) {
  const done = {
    status: result.ok ? ("succeeded" as const) : ("failed" as const),
    providerReference: result.ok ? result.providerReference : undefined,
    failureReason: result.ok ? undefined : result.reason,
    completedAt: new Date(),
  }
  // Announced in the same update that stores the answer (outbox, task 23): whatever moves the order on hears of it.
  const fact = newEvent({
    type: paymentEventType({ type: attempt.type, status: done.status }),
    producer: "payments",
    aggregate: { type: "payment_attempt", id: String(attempt._id) },
    correlationId: attempt.correlationId ?? newCorrelationId(),
    occurredAt: done.completedAt,
    data: {
      subjectKind: attempt.subjectKind,
      subjectId: String(attempt.subjectId),
      subjectReference: attempt.subjectReference,
      amountCents: attempt.amountCents,
      currency: currencyOf(attempt),
      providerReference: done.providerReference ?? null,
      reason: done.failureReason ?? null,
    },
  })
  // A failed refund gives back its reservation of the charge, so the refund can be tried again.
  const release = attempt.type === "refund" && !result.ok ? { $unset: { openRefundFor: 1 } } : {}
  const stored = await PaymentAttempt.findOneAndUpdate({ _id: attempt._id, status: { $in: ["pending", "unknown"] } }, { $set: done, $push: { outbox: fact }, ...release }, { new: true }).lean<PaymentAttemptDoc>()
  await recordAttemptInLedger(stored ?? (await PaymentAttempt.findById(attempt._id).lean<PaymentAttemptDoc>())!)
  if (stored) {
    await relaySoon(PaymentAttempt, attempt._id)
    // Its consumers run now (a referral reward, for one); the order's waits for checkout to finish.
    await dispatchSoon(PaymentAttempt, attempt._id)
  }
}

/**
 * Charges the customer. A `PaymentAttempt` is written before the provider (or wallet)
 * is asked, carrying the idempotency key sent with the request; the answer is stored on
 * it and then written to the `Transaction` ledger, whatever the outcome.
 */
export async function charge(subject: Subject, amount: Money, source: PaymentSource = { type: "card" }, correlationId?: string) {
  const { debitWallet } = await import("./wallet")
  const card = source.type === "card" ? paymentProvider() : null
  const attempt = (
    await PaymentAttempt.create({
      type: "charge",
      customer: subject.customer,
      subjectKind: subject.kind,
      subjectId: subject.id,
      subjectReference: subject.reference,
      description: subject.description,
      correlationId,
      amountCents: amount.amount,
      currency: amount.currency,
      method: source.type,
      provider: card ? card.name : "wallet",
      wallet: source.type === "wallet" ? source.walletId : undefined,
      idempotencyKey: newAttemptKey(),
    })
  ).toObject() as PaymentAttemptDoc

  const result: Outcome = card
    ? await card.charge({ amount, description: subject.description, reference: subject.reference, customerId: subject.customer.toString(), idempotencyKey: attempt.idempotencyKey })
    : await debitWallet((source as { walletId: string }).walletId, subject.customer, amount, { kind: subject.kind, id: subject.id, description: subject.description }, attempt.idempotencyKey)
  // A referral reward this earns is paid by the outbox consumer of the payment's event, not here:
  // it can't fail the checkout, and it's retried until it's paid.
  await completeAttempt(attempt, result)
  return result
}

/**
 * Posts a wallet payment attempt (a payment or a refund) to its wallet, keyed by the
 * attempt's idempotency key: posting it again, after a crash or from the scheduled
 * job, returns the entry already posted instead of moving the money twice.
 */
export async function postWalletAttempt(attempt: PaymentAttemptDoc): Promise<Outcome> {
  const { creditWallet, debitWallet } = await import("./wallet")
  const amount = money(attempt.amountCents, currencyOf(attempt))
  const subject = { kind: attempt.subjectKind, id: attempt.subjectId, description: attempt.description.replace(/^Refund: /, "") }
  return attempt.type === "refund"
    ? creditWallet(attempt.wallet!, attempt.customer, amount, "refund", attempt.description, subject, attempt.idempotencyKey)
    : debitWallet(attempt.wallet!, attempt.customer, amount, subject, attempt.idempotencyKey)
}

/**
 * Refunds the successful charge for a subject back to where it came from (card or
 * wallet): whatever of it isn't refunded yet. Returns "refunded" once the whole charge
 * is back with the customer, "none" when there was no successful charge.
 *
 * Safe to call twice, and from two places at once (review finding DC-001). The refund
 * attempt reserves the charge in the same insert that creates it (unique
 * `openRefundFor`), so only one refund per charge is ever in flight or done. A caller
 * that loses the race resumes the refund already open, with its idempotency key: the
 * provider (or the wallet ledger, DC-002) moves the money once however often it's asked.
 */
export async function refund(kind: SubjectKind, id: Types.ObjectId, correlationId?: string): Promise<"refunded" | "none"> {
  // The amount left is read from the ledger, so first write any row a crash kept out of it
  // (an answered charge or refund whose Transaction was never written). One row per attempt.
  const answered = await PaymentAttempt.find({ subjectKind: kind, subjectId: id, status: "succeeded" }).lean<PaymentAttemptDoc[]>()
  for (const attempt of answered) await recordAttemptInLedger(attempt)

  for (let round = 0; round < MAX_REFUND_ROUNDS; round++) {
    const charges = await Transaction.find({ subjectKind: kind, subjectId: id, status: "succeeded" }).lean()
    const original = charges.find((t) => t.type === "charge")
    if (!original) return "none"

    const open = await PaymentAttempt.findOne({ openRefundFor: original._id }).lean<PaymentAttemptDoc>()
    if (open) {
      if (open.status === "succeeded") return "refunded"
      if (open.status === "failed") continue // its reservation is being given back: look again
      return finishRefund(open)
    }
    // Refunds from before reservations: one still open must finish (or be settled) first.
    const unreserved = await PaymentAttempt.exists({ type: "refund", subjectKind: kind, subjectId: id, status: { $in: ["pending", "unknown"] }, openRefundFor: { $exists: false } })
    if (unreserved) throw new AppError("A refund for this order is already being processed. Please contact support if it doesn't arrive.")

    const amount = refundOwed(charges)!
    if (!isPositive(amount)) return "refunded"

    const toWallet = original.provider === "wallet" && Boolean(original.wallet)
    let attempt: PaymentAttemptDoc
    try {
      attempt = (
        await PaymentAttempt.create({
          type: "refund",
          customer: original.customer,
          subjectKind: kind,
          subjectId: id,
          subjectReference: original.subjectReference,
          description: `Refund: ${original.description}`,
          correlationId,
          amountCents: amount.amount,
          currency: amount.currency,
          method: toWallet ? "wallet" : "card",
          provider: original.provider,
          wallet: original.wallet,
          idempotencyKey: newAttemptKey(),
          refundOf: original.attempt,
          openRefundFor: original._id,
        })
      ).toObject() as PaymentAttemptDoc
    } catch (error) {
      if ((error as { code?: number }).code === 11000) continue // another refund reserved this charge first: resume that one
      throw error
    }
    return finishRefund(attempt, original.providerReference ?? undefined)
  }
  throw new ConflictError("This refund is being processed right now. Please try again in a moment.")
}

/** Rounds of "someone else reserved it, look again" before giving up. */
const MAX_REFUND_ROUNDS = 4

/** Sends a refund attempt to its wallet or the provider and stores the answer. Asking again with the same attempt moves no more money. */
async function finishRefund(attempt: PaymentAttemptDoc, providerReference?: string): Promise<"refunded"> {
  let result: Outcome
  if (attempt.method === "wallet") {
    result = await postWalletAttempt(attempt)
  } else {
    const reference = providerReference ?? (await Transaction.findById(attempt.openRefundFor).select("providerReference").lean())?.providerReference
    result = await paymentProvider().refund({ providerReference: reference!, amount: money(attempt.amountCents, currencyOf(attempt)), idempotencyKey: attempt.idempotencyKey })
  }
  await completeAttempt(attempt, result)
  if (!result.ok) throw new AppError("The refund could not be processed. Please contact support.")
  return "refunded"
}

type Machine<S extends string> = Parameters<typeof assertTransition<S>>[0]

/** An event recorded alongside a transition, e.g. fulfilment starting when the payment succeeds. */
type AlsoRecord = { machine: Machine<string>; status: string }

/**
 * Moves an order to a new status atomically.
 *
 * The update only matches if the document is still in the status we validated
 * against (and matches `where`), so two people clicking at once can't both succeed
 * (no double refunds, no "delivered" order being cancelled).
 */
export async function transition<S extends string, D extends { _id: Types.ObjectId }>(opts: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: Model<any>
  machine: Machine<S>
  doc: D
  /** The field holding this machine's status. Defaults to `status`. */
  field?: string
  /** Further conditions the document must still meet, e.g. `{ paymentStatus: "paid" }`. */
  where?: Record<string, unknown>
  to: S
  actor: Actor
  /** Id of the user making the change, kept on the event for the audit trail. */
  by?: string
  note?: string
  /** Facts the transition's guards need, e.g. `{ delivery_proof: true }`. */
  facts?: GuardFacts
  /** The operation this change belongs to; a new one is made when absent. */
  correlationId?: string
  set?: Record<string, unknown>
  alsoRecord?: AlsoRecord[]
  /** More about this change, for the consumers of its outbox fact (e.g. why a booking failed). */
  factData?: Record<string, unknown>
}) {
  const { model, machine, doc, to, actor, by, set } = opts
  const field = opts.field ?? "status"
  const from = (doc as Record<string, unknown>)[field] as S
  const note = opts.note?.trim() || undefined
  const correlationId = opts.correlationId ?? newCorrelationId()
  const rule = assertTransition(machine, from, to, actor, note, opts.facts)
  const at = new Date()
  // A change that refunds opens the refund in this same update (lib/services/refunds.ts):
  // a refund is owed exactly when the order ended, whatever stops after this write.
  const alsoRecord = [...(opts.alsoRecord ?? []), ...(rule.refunds ? [{ machine: refundMachine, status: refundMachine.initial }] : [])]
  const events = [
    { status: to, from, machine: machine.key, actor, by, note, correlationId, at },
    ...alsoRecord.map((e) => ({ status: e.status, machine: e.machine.key, actor, by, correlationId, at })),
  ]
  // The facts, for the outbox: written in this same update, so they exist exactly when the change does.
  const aggregate = aggregateName(model.modelName)
  const reference = ((doc as Record<string, unknown>).reference as string | undefined) ?? null
  const fact = (type: string, data: Record<string, unknown>) =>
    newEvent({ type: `${aggregate}.${type}`, producer: "orders", aggregate: { type: aggregate, id: String(doc._id) }, correlationId, occurredAt: at, data: { reference, ...data } })
  const facts = [fact(to, { ...opts.factData, machine: machine.key, from, to, actor })]
  if (rule.refunds) facts.push(fact(refundMachine.initial, { machine: refundMachine.key, to: refundMachine.initial, actor }))
  const opened = rule.refunds ? { refundStatus: refundMachine.initial, refundTries: 0 } : {}
  const updated = await model
    .findOneAndUpdate(
      { ...opts.where, _id: doc._id, [field]: from } as never,
      { $set: { [field]: to, ...opened, ...set }, $push: { events: { $each: events }, outbox: { $each: facts } } } as never,
      { returnDocument: "after" },
    )
    .lean<D>()
    .catch((error: { code?: number }) => {
      // A unique index refused the new state, e.g. a booking moving back into a slot
      // someone else took meanwhile. Nothing was written.
      if (error?.code === 11000) throw new ConflictError("This can't be done any more: it would clash with another booking. Refresh to see the latest.")
      throw error
    })
  if (!updated) throw new TransitionError("stale_state", "This item was just updated by someone else. Refresh and try again.")
  await relaySoon(model, doc._id)
  return { updated, refunds: Boolean(rule.refunds), correlationId }
}
