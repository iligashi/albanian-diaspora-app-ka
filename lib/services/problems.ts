import { Types } from "mongoose"
import { RECONCILIATION_LABELS } from "@/lib/domain/reconciliation"
import { giftFulfilmentMachine, MIN_REASON_LENGTH } from "@/lib/domain/workflow"
import { format, money } from "@/lib/domain/money"
import { GiftOrder, OutboxEvent, PaymentAttempt, ProblemResolution, ProviderEvent, User, type GiftOrderDoc } from "@/lib/models"
import { AppError, currencyOf, newCorrelationId } from "./core"
import { announcePaidOrder } from "./orders"
import { openRefunds } from "./refunds"
import { findReconciliationProblems } from "./reconciliation"

export const PROBLEM_CATEGORIES = ["ledger", "payment", "provider_event", "outbox"] as const
export type ProblemCategory = (typeof PROBLEM_CATEGORIES)[number]

export const PROBLEM_CATEGORY_LABELS: Record<ProblemCategory, string> = {
  ledger: "Order and ledger disagree",
  payment: "Payment with no answer",
  provider_event: "Provider notice to check",
  outbox: "Background task that kept failing",
}

/** Something about money or an order that needs a person, and how to deal with it. */
export type Problem = {
  /** Stable across runs: what a resolution is recorded against. */
  key: string
  category: ProblemCategory
  title: string
  /** What support should do. */
  action: string
  /** Facts that help, e.g. the provider and the key to look up. */
  details: string[]
  reference?: string
  href?: string
  at: Date
  /** A repair this page can make, besides marking it handled. */
  repair?: { kind: "send_gift_to_shop"; orderId: string }
}

const MAX_PER_SOURCE = 200

/**
 * Every open problem, oldest first: orders that disagree with the ledger, payments that
 * never got an answer, provider notices that contradict our records or ran out of tries,
 * and background tasks that ran out of tries. Ones support marked handled are left out.
 * Refunds that didn't go through have their own page and are only counted here.
 */
export async function openProblems(now = new Date()): Promise<{ problems: Problem[]; refundsWaiting: number }> {
  const [ledger, attempts, events, outbox, refunds] = await Promise.all([
    findReconciliationProblems(now),
    PaymentAttempt.find({ status: "unknown" }).sort({ createdAt: 1 }).limit(MAX_PER_SOURCE).lean(),
    ProviderEvent.find({ status: { $in: ["needs_review", "dead_letter"] } }).select("provider eventId type status lastError attempts createdAt").sort({ createdAt: 1 }).limit(MAX_PER_SOURCE).lean(),
    OutboxEvent.find({ status: "failed" }).select("type aggregate data lastError attempts createdAt").sort({ createdAt: 1 }).limit(MAX_PER_SOURCE).lean(),
    openRefunds(),
  ])

  const problems: Problem[] = [
    ...ledger.map((f): Problem => ({
      key: `reconcile:${f.problem}:${f.kind}:${f.id}`,
      category: "ledger",
      title: RECONCILIATION_LABELS[f.problem].title,
      action: RECONCILIATION_LABELS[f.problem].action,
      details: [KIND_LABELS[f.kind]],
      reference: f.reference,
      href: f.kind === "gift" ? `/admin/orders/${f.id}` : f.kind === "bill" ? "/admin/bills?view=history" : undefined,
      at: f.createdAt,
      ...(f.problem === "paid_not_fulfilling" && { repair: { kind: "send_gift_to_shop" as const, orderId: f.id } }),
    })),
    ...attempts.map((a): Problem => ({
      key: `payment:${a._id}`,
      category: "payment",
      title: a.type === "refund" ? "Refund with no answer" : "Charge with no answer",
      action: "The provider never answered, so nobody knows whether money moved. Look the key up with the provider, then settle the order by hand.",
      details: [`${format(money(a.amountCents, currencyOf(a)))} by ${a.provider}`, `key ${a.idempotencyKey}`],
      reference: a.subjectReference,
      href: a.subjectKind === "gift" ? `/admin/orders/${a.subjectId}` : undefined,
      at: a.createdAt,
    })),
    ...events.map((e): Problem => ({
      key: `provider-event:${e._id}`,
      category: "provider_event",
      title: e.status === "needs_review" ? "Provider notice contradicts our records" : "Provider notice ran out of tries",
      action:
        e.status === "needs_review"
          ? "It was never applied. Check with the provider which is right; if our record is wrong, fix the order by hand."
          : "Handling it kept failing, so it's no longer retried. Check what it says and whether the order already reflects it.",
      details: [`${e.provider} ${e.type}`, `event ${e.eventId}`, ...(e.lastError ? [e.lastError.slice(0, 200)] : [])],
      at: e.createdAt,
    })),
    ...outbox.map((o): Problem => ({
      key: `outbox:${o._id}`,
      category: "outbox",
      title: "Background task kept failing",
      action: "A follow-up step (a notice, or moving an order on) failed every try and is no longer retried. Check the order and do the step by hand.",
      details: [o.type, ...(o.lastError ? [o.lastError.slice(0, 200)] : [])],
      reference: typeof (o.data as { reference?: unknown })?.reference === "string" ? (o.data as { reference: string }).reference : undefined,
      href: o.aggregate?.type === "gift_order" ? `/admin/orders/${o.aggregate.id}` : undefined,
      at: o.createdAt,
    })),
  ]

  const handled = new Set((await ProblemResolution.find({ key: { $in: problems.map((p) => p.key) } }).select("key").lean()).map((r) => r.key))
  return {
    problems: problems.filter((p) => !handled.has(p.key)).sort((a, b) => a.at.getTime() - b.at.getTime()),
    refundsWaiting: refunds.length,
  }
}

const KIND_LABELS = { gift: "Gift order", bill: "Bill", booking: "Booking" } as const

/** Problems support marked handled, newest first, with who and why. */
export async function handledProblems(limit = 50) {
  return ProblemResolution.find().sort({ createdAt: -1 }).limit(limit).lean()
}

/**
 * Support records how they dealt with a problem; it leaves the list. Nothing else
 * changes: any fix to the order or the money is made where it belongs. Recording the
 * same key twice keeps the first, like a double click.
 */
export async function resolveProblem(key: string, note: string, adminId: string) {
  const trimmed = note.trim()
  if (trimmed.length < MIN_REASON_LENGTH) throw new AppError("Say how you dealt with it.")
  const { problems } = await openProblems()
  const problem = problems.find((p) => p.key === key)
  if (!problem) throw new AppError("This problem is no longer open. Refresh to see the latest.")
  const admin = await User.findById(adminId).select("firstName lastName").lean()
  await ProblemResolution.updateOne(
    { key },
    { $setOnInsert: { key, note: trimmed, by: new Types.ObjectId(adminId), title: problem.title, reference: problem.reference, byName: admin ? `${admin.firstName} ${admin.lastName}`.trim() : undefined } },
    { upsert: true },
  )
}

/**
 * The repair for a paid gift whose delivery never started (reconciliation's
 * paid_not_fulfilling): starts delivery as paying would have, and tells the shop. Only
 * applies while the order is still paid with no delivery step, so it can't run twice
 * or touch an order that moved on meanwhile.
 */
export async function sendGiftToShop(orderId: string, note: string, adminId: string) {
  const trimmed = note.trim()
  if (trimmed.length < MIN_REASON_LENGTH) throw new AppError("Say why, for the order's history.")
  const correlationId = newCorrelationId()
  const status = giftFulfilmentMachine.initial
  const updated = await GiftOrder.findOneAndUpdate(
    { _id: orderId, paymentStatus: "paid", fulfilmentStatus: { $exists: false } },
    { $set: { fulfilmentStatus: status }, $push: { events: { status, machine: giftFulfilmentMachine.key, actor: "admin", by: adminId, note: trimmed, correlationId, at: new Date() } } },
    { returnDocument: "after" },
  ).lean<GiftOrderDoc>()
  if (!updated) throw new AppError("This order isn't waiting to be sent to the shop any more. Refresh to see the latest.")
  await announcePaidOrder("gift", orderId, `send-to-shop:${orderId}`)
  return updated
}
