import "server-only"
import type { Types } from "mongoose"
import { format, money } from "../domain/money"
import { PaymentAttempt, ProviderEvent, User, WalletEntry, type PaymentAttemptDoc, type ProviderEventDoc } from "../models"
import { webhookAdapter, type ProviderAnswer } from "../webhooks"
import { completeAttempt, currencyOf, notify, postWalletAttempt, recordAttemptInLedger } from "./core"

/**
 * How long an attempt may wait for its provider's answer before support is asked to
 * check it. Card calls take seconds; this long means the process stopped mid-call.
 */
export const STUCK_ATTEMPT_AFTER_MS = 15 * 60_000
/** How far back the scheduled job looks for answered attempts missing from the ledger. */
const LEDGER_REPAIR_WINDOW_MS = 30 * 24 * 60 * 60_000

function describe(attempt: PaymentAttemptDoc) {
  return `${attempt.type === "refund" ? "Refund" : "Charge"} of ${format(money(attempt.amountCents, currencyOf(attempt)))} for ${attempt.subjectReference}`
}

async function notifyAdmins(title: string, body: string) {
  const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
  await Promise.all(admins.map((a) => notify(a._id, title, body, "/admin")))
}

/**
 * Finishes payment attempts a crash left part way:
 *
 * - an attempt with the provider's answer but no `Transaction` gets its ledger entry
 *   (unique per attempt, so this can't double it);
 * - a wallet attempt that never stored its answer is settled from the wallet ledger,
 *   where its entry is keyed by the attempt's idempotency key (settleWalletAttempts);
 * - a card attempt still pending after STUCK_ATTEMPT_AFTER_MS never stored an answer, so
 *   nobody knows if money moved: it becomes `unknown` and support is asked to check
 *   the provider for its idempotency key (until that alert has gone out). Nothing is
 *   retried, credited or refunded on a guess; a late answer still settles it.
 *
 * Run from the scheduled job; safe to run often and concurrently.
 */
export async function settlePaymentAttempts(now = new Date()) {
  const summary = { recorded: 0, wallet: 0, unknown: 0 }

  const unrecorded = await PaymentAttempt.aggregate<PaymentAttemptDoc>([
    { $match: { status: { $in: ["succeeded", "failed"] }, createdAt: { $gte: new Date(now.getTime() - LEDGER_REPAIR_WINDOW_MS) } } },
    { $lookup: { from: "transactions", localField: "_id", foreignField: "attempt", as: "ledger" } },
    { $match: { ledger: { $size: 0 } } },
    { $project: { ledger: 0 } },
  ])
  for (const attempt of unrecorded) {
    await recordAttemptInLedger(attempt)
    summary.recorded++
  }

  summary.wallet = await settleWalletAttempts(now)

  const flagged = await PaymentAttempt.updateMany({ status: "pending", method: { $ne: "wallet" }, createdAt: { $lte: new Date(now.getTime() - STUCK_ATTEMPT_AFTER_MS) } }, { $set: { status: "unknown", flaggedUnknownAt: now } })
  summary.unknown = flagged.modifiedCount

  // Alerts are tracked apart from the status, so one that failed to send goes out on the next run.
  const unalerted = await PaymentAttempt.find({ status: "unknown", alertedAt: { $exists: false } }).lean<PaymentAttemptDoc[]>()
  for (const attempt of unalerted) {
    await notifyAdmins(`Check payment ${attempt.subjectReference}`, `${describe(attempt)} (${attempt.provider}, key ${attempt.idempotencyKey}) never recorded an answer. Check the provider, then settle the order by hand.`)
    await PaymentAttempt.updateOne({ _id: attempt._id, alertedAt: { $exists: false } }, { $set: { alertedAt: new Date() } })
  }

  // Attempts support was told were unknown, since settled by a late answer or a webhook: tell them how it ended.
  const resolved = await PaymentAttempt.find({ status: { $in: ["succeeded", "failed"] }, flaggedUnknownAt: { $exists: true }, resolvedAlertAt: { $exists: false } }).lean<PaymentAttemptDoc[]>()
  for (const attempt of resolved) await alertResolved(attempt)
  return summary
}

/**
 * Wallet payments and refunds don't need a person to check a provider: the wallet
 * ledger is ours, and each entry carries the attempt's idempotency key (`operation`).
 * For an attempt that never stored its answer, after STUCK_ATTEMPT_AFTER_MS:
 *
 * - its entry exists: the money moved, so it succeeded;
 * - no entry, a payment: nothing was taken, so it failed (the order then moves to
 *   payment_failed through the outbox) — the process that would have posted it
 *   stopped long ago;
 * - no entry, a refund: the customer is still owed it, so it's posted now, once.
 *
 * Entries posted before they were keyed have no `operation`; for those the entry is
 * matched by wallet, order, type and amount, posted after the attempt was made.
 */
export async function settleWalletAttempts(now = new Date()) {
  const stuck = await PaymentAttempt.find({
    method: "wallet",
    status: { $in: ["pending", "unknown"] },
    createdAt: { $lte: new Date(now.getTime() - STUCK_ATTEMPT_AFTER_MS) },
  }).lean<PaymentAttemptDoc[]>()
  let settled = 0
  const { flushWalletLedger } = await import("./wallet")
  for (const attempt of stuck) {
    // A crash between the wallet's commit and its ledger row leaves the entry only on the wallet.
    if (attempt.wallet) await flushWalletLedger(attempt.wallet)
    const entry =
      (await WalletEntry.findOne({ operation: attempt.idempotencyKey }).select("_id").lean()) ??
      (await WalletEntry.findOne({
        wallet: attempt.wallet,
        operation: { $exists: false },
        subjectId: attempt.subjectId,
        type: attempt.type === "refund" ? "refund" : "payment",
        amountCents: attempt.type === "refund" ? attempt.amountCents : -attempt.amountCents,
        createdAt: { $gte: attempt.createdAt },
      })
        .select("_id")
        .lean())
    if (entry) await completeAttempt(attempt, { ok: true, providerReference: entry._id.toString() })
    else if (attempt.type === "refund") await completeAttempt(attempt, await postWalletAttempt(attempt))
    else await completeAttempt(attempt, { ok: false, reason: "The wallet payment didn't go through." })
    settled++
  }
  return settled
}

/**
 * Tells support how a payment they were asked to check ended, so they can settle its
 * order to match (moving the order on by itself is tasks 23–24). Tracked on the
 * attempt, so an alert that fails to send is retried by the scheduled job.
 */
async function alertResolved(attempt: PaymentAttemptDoc, source?: string) {
  if (!attempt.flaggedUnknownAt || attempt.resolvedAlertAt || (attempt.status !== "succeeded" && attempt.status !== "failed")) return
  await notifyAdmins(
    `Payment ${attempt.subjectReference} ${attempt.status === "succeeded" ? "confirmed" : "failed"}`,
    `${describe(attempt)} was ${attempt.status}${source ? ` according to ${source}` : ""}, after being marked unknown. The order is moved on to match by the scheduled job; check it if it hasn't changed within the hour.`,
  )
  await PaymentAttempt.updateOne({ _id: attempt._id, resolvedAlertAt: { $exists: false } }, { $set: { resolvedAlertAt: new Date() } })
}

export type IncomingProviderEvent = {
  provider: string
  eventId: string
  type: string
  providerReference?: string
  payload: Record<string, unknown>
  signatureVerified: boolean
}

/**
 * Stores a provider notification before anything acts on it (roadmap §5.3, step 8).
 * A redelivery of the same event (same provider and event id) returns the stored one
 * with `duplicate: true` instead of a second record, so it's handled once.
 */
export async function recordProviderEvent(input: IncomingProviderEvent): Promise<{ event: ProviderEventDoc; duplicate: boolean }> {
  try {
    const created = await ProviderEvent.create({ ...input, status: input.signatureVerified ? "received" : "ignored", lastError: input.signatureVerified ? undefined : "Signature not verified" })
    return { event: created.toObject() as ProviderEventDoc, duplicate: false }
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error
    const existing = await ProviderEvent.findOne({ provider: input.provider, eventId: input.eventId }).lean<ProviderEventDoc>()
    return { event: existing!, duplicate: true }
  }
}

/** The attempt a provider reference belongs to, for matching an incoming event to what was asked. */
export async function attemptForProviderReference(provider: string, providerReference: string) {
  return PaymentAttempt.findOne({ provider, providerReference }).lean<PaymentAttemptDoc>()
}

// ------------------------------------------------------------------ the inbox

/** Handling attempts before an event is left to support. */
export const MAX_EVENT_ATTEMPTS = 5
/** A stored event not yet handled after this long was dropped by a crash; the scheduled job handles it. */
const UNHANDLED_EVENT_AFTER_MS = 60_000

type Handled = { status: "processed" | "ignored" | "needs_review"; note?: string; attempt?: PaymentAttemptDoc }

/** The payment attempt an answer is about: by the key we sent, else by the provider's reference. Always the provider's own. */
async function attemptFor(provider: string, answer: ProviderAnswer) {
  if (answer.idempotencyKey) {
    const byKey = await PaymentAttempt.findOne({ provider, idempotencyKey: answer.idempotencyKey }).lean<PaymentAttemptDoc>()
    if (byKey) return byKey
  }
  return answer.providerReference ? attemptForProviderReference(provider, answer.providerReference) : null
}

async function handle(event: ProviderEventDoc): Promise<Handled> {
  const adapter = webhookAdapter(event.provider)
  if (!adapter) throw new Error(`Webhooks from ${event.provider} aren't accepted here`)
  const answer = adapter.interpret(event.payload)
  if (!answer) return { status: "ignored", note: "Event type not acted on" }
  const attempt = await attemptFor(event.provider, answer)
  if (!attempt) return { status: "ignored", note: "No payment of ours matches this event" }

  // The provider must be describing what we asked for; anything else is for a person.
  if (attempt.type !== answer.type || attempt.amountCents !== answer.amountCents || currencyOf(attempt) !== answer.currency) {
    return { status: "needs_review", attempt, note: `Event is a ${answer.type} of ${answer.amountCents} ${answer.currency}; we asked for a ${attempt.type} of ${attempt.amountCents} ${currencyOf(attempt)}` }
  }
  if (answer.ok && !answer.providerReference) return { status: "needs_review", attempt, note: "Success event without a provider reference" }

  let current = attempt
  if (attempt.status === "pending" || attempt.status === "unknown") {
    // The provider's word settles an attempt that never stored an answer (or is still waiting for one).
    await completeAttempt(attempt, answer.ok ? { ok: true, providerReference: answer.providerReference! } : { ok: false, reason: answer.reason ?? "Declined by the provider" })
    current = (await PaymentAttempt.findById(attempt._id).lean<PaymentAttemptDoc>())!
  }
  const agrees = (current.status === "succeeded") === answer.ok && (!answer.ok || !current.providerReference || current.providerReference === answer.providerReference)
  if (!agrees) {
    return { status: "needs_review", attempt: current, note: `Provider says ${answer.ok ? "succeeded" : "failed"}; we recorded ${current.status}${current.providerReference ? ` (${current.providerReference})` : ""}` }
  }
  return { status: "processed", attempt: current }
}

/**
 * Applies one stored provider event (roadmap §5.3–5.4). Safe to repeat and to run
 * concurrently: settling an attempt is conditional and the ledger is unique per
 * attempt, so the same event handled twice changes nothing the second time.
 *
 * - An attempt still pending or `unknown` is settled with the provider's answer. If it
 *   had been given up as `unknown`, support is told how it ended so the order can be
 *   settled (alertResolved); moving the order on by itself is the outbox's job (tasks 23–24).
 * - An answer that agrees with what we recorded is simply marked processed.
 * - A disagreement (outcome, amount, currency, kind or reference) is never applied:
 *   the event goes to `needs_review` and support is alerted.
 * - An error leaves it `failed`, retried by the scheduled job up to MAX_EVENT_ATTEMPTS.
 */
export async function processProviderEvent(eventId: Types.ObjectId) {
  const event = await ProviderEvent.findOneAndUpdate(
    { _id: eventId, signatureVerified: true, status: { $in: ["received", "failed"] }, attempts: { $lt: MAX_EVENT_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { new: true },
  ).lean<ProviderEventDoc>()
  if (!event) return null
  try {
    const handled = await handle(event)
    await ProviderEvent.updateOne(
      { _id: event._id },
      { $set: { status: handled.status, processedAt: new Date(), attempt: handled.attempt?._id, ...(handled.note ? { lastError: handled.note } : {}) }, ...(handled.note ? {} : { $unset: { lastError: 1 } }) },
    )
    if (handled.status === "needs_review") await alertEvent(event, handled.note!)
    // Best effort here; if it fails, the scheduled job sends it (settlePaymentAttempts).
    if (handled.status === "processed" && handled.attempt) {
      await alertResolved(handled.attempt, `${event.provider} (event ${event.eventId})`).catch((error: unknown) => console.error("[payments] couldn't send a resolved-payment alert; the scheduled job will", error))
    }
    return handled.status
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await ProviderEvent.updateOne({ _id: event._id }, { $set: { status: "failed", lastError: message.slice(0, 500) } })
    if (event.attempts >= MAX_EVENT_ATTEMPTS) await alertEvent(event, `Gave up after ${event.attempts} tries: ${message}`)
    return "failed"
  }
}

/** Tells support about an event a person has to look at; once sent, it isn't sent again. */
async function alertEvent(event: ProviderEventDoc, why: string) {
  const fresh = await ProviderEvent.findOne({ _id: event._id, alertedAt: { $exists: false } }).select("_id").lean()
  if (!fresh) return
  await notifyAdmins(`Check ${event.provider} event ${event.eventId}`, `${event.type}: ${why}`)
  await ProviderEvent.updateOne({ _id: event._id, alertedAt: { $exists: false } }, { $set: { alertedAt: new Date() } })
}

/**
 * Handles stored events a crash left unhandled and retries failed ones, then sends any
 * alert that didn't go out. Run from the scheduled job (a worker with leases takes this
 * over in task 24).
 */
export async function retryProviderEvents(now = new Date()) {
  const summary = { processed: 0, ignored: 0, needsReview: 0, failed: 0 }
  const due = await ProviderEvent.find({
    signatureVerified: true,
    attempts: { $lt: MAX_EVENT_ATTEMPTS },
    $or: [{ status: "failed" }, { status: "received", createdAt: { $lte: new Date(now.getTime() - UNHANDLED_EVENT_AFTER_MS) } }],
  })
    .select("_id")
    .sort({ createdAt: 1 })
    .limit(100)
    .lean()
  for (const { _id } of due) {
    const status = await processProviderEvent(_id)
    if (status === "processed") summary.processed++
    else if (status === "ignored") summary.ignored++
    else if (status === "needs_review") summary.needsReview++
    else if (status === "failed") summary.failed++
  }

  const unalerted = await ProviderEvent.find({
    alertedAt: { $exists: false },
    $or: [{ status: "needs_review" }, { status: "failed", attempts: { $gte: MAX_EVENT_ATTEMPTS } }],
  }).lean<ProviderEventDoc[]>()
  for (const event of unalerted) await alertEvent(event, event.lastError ?? "Needs review")
  return summary
}
