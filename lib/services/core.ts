import "server-only"
import { randomUUID } from "node:crypto"
import type { Model, Types } from "mongoose"
import { assertTransition, TransitionError, type Actor, type GuardFacts } from "../domain/workflow"
import { Notification, Transaction, type SubjectKind } from "../models"
import { CARD_PAYMENTS_UNAVAILABLE } from "../domain/card-payments"
import { DEFAULT_CURRENCY, isPositive, money, subtract, sum, type Currency, type Money } from "../domain/money"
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

export async function notify(userId: Types.ObjectId | string, title: string, body: string, href?: string) {
  await Notification.create({ user: userId, title, body, href })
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

/** Charges the customer and records the attempt in the ledger, whatever the outcome. */
export async function charge(subject: Subject, amount: Money, source: PaymentSource = { type: "card" }, correlationId?: string) {
  const { debitWallet, rewardReferral } = await import("./wallet")
  let provider: string
  let result: { ok: true; providerReference: string } | { ok: false; reason: string }
  if (source.type === "wallet") {
    provider = "wallet"
    result = await debitWallet(source.walletId, subject.customer, amount, { kind: subject.kind, id: subject.id, description: subject.description })
  } else {
    const card = paymentProvider()
    provider = card.name
    result = await card.charge({ amount, description: subject.description, reference: subject.reference, customerId: subject.customer.toString() })
  }
  await Transaction.create({
    customer: subject.customer,
    subjectKind: subject.kind,
    subjectId: subject.id,
    subjectReference: subject.reference,
    correlationId,
    description: subject.description,
    type: "charge",
    amountCents: amount.amount,
    currency: amount.currency,
    provider,
    providerReference: result.ok ? result.providerReference : undefined,
    wallet: source.type === "wallet" ? source.walletId : undefined,
    status: result.ok ? "succeeded" : "failed",
    failureReason: result.ok ? undefined : result.reason,
  })
  if (result.ok) await rewardReferral(subject.customer)
  return result
}

/**
 * Refunds the successful charge for a subject back to where it came from (card
 * or wallet). Safe to call twice: it refuses to refund more than was charged.
 * Returns "refunded" once the whole charge is back with the customer, "none" when
 * nothing was charged; throws when the provider refuses.
 */
export async function refund(kind: SubjectKind, id: Types.ObjectId, correlationId?: string): Promise<"refunded" | "none"> {
  const charges = await Transaction.find({ subjectKind: kind, subjectId: id, status: "succeeded" }).lean()
  const original = charges.find((t) => t.type === "charge")
  if (!original) return "none"
  const currency = currencyOf(original)
  const alreadyRefunded = sum(
    charges.filter((t) => t.type === "refund").map((t) => money(t.amountCents, currencyOf(t))),
    currency,
  )
  const amount = subtract(money(original.amountCents, currency), alreadyRefunded)
  if (!isPositive(amount)) return "refunded"

  let result: { ok: true; providerReference: string } | { ok: false; reason: string }
  if (original.provider === "wallet" && original.wallet) {
    const { creditWallet } = await import("./wallet")
    result = await creditWallet(original.wallet, original.customer, amount, "refund", `Refund: ${original.description}`, { kind, id, description: original.description })
  } else {
    result = await paymentProvider().refund({ providerReference: original.providerReference!, amount })
  }
  await Transaction.create({
    customer: original.customer,
    subjectKind: kind,
    subjectId: id,
    subjectReference: original.subjectReference,
    description: `Refund: ${original.description}`,
    correlationId,
    type: "refund",
    amountCents: amount.amount,
    currency: amount.currency,
    provider: original.provider,
    wallet: original.wallet,
    providerReference: result.ok ? result.providerReference : undefined,
    status: result.ok ? "succeeded" : "failed",
    failureReason: result.ok ? undefined : result.reason,
  })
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
}) {
  const { model, machine, doc, to, actor, by, set } = opts
  const field = opts.field ?? "status"
  const from = (doc as Record<string, unknown>)[field] as S
  const note = opts.note?.trim() || undefined
  const correlationId = opts.correlationId ?? newCorrelationId()
  const rule = assertTransition(machine, from, to, actor, note, opts.facts)
  const at = new Date()
  const events = [
    { status: to, from, machine: machine.key, actor, by, note, correlationId, at },
    ...(opts.alsoRecord ?? []).map((e) => ({ status: e.status, machine: e.machine.key, actor, by, correlationId, at })),
  ]
  const updated = await model
    .findOneAndUpdate(
      { ...opts.where, _id: doc._id, [field]: from } as never,
      { $set: { [field]: to, ...set }, $push: { events: { $each: events } } } as never,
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
  return { updated, refunds: Boolean(rule.refunds), correlationId }
}
