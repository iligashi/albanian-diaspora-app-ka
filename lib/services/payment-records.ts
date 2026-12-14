import "server-only"
import { format, money } from "../domain/money"
import { PaymentAttempt, ProviderEvent, User, type PaymentAttemptDoc, type ProviderEventDoc } from "../models"
import { currencyOf, notify, recordAttemptInLedger } from "./core"

/**
 * How long an attempt may wait for its provider's answer before support is asked to
 * check it. Card calls take seconds; this long means the process stopped mid-call.
 */
export const STUCK_ATTEMPT_AFTER_MS = 15 * 60_000
/** How far back the scheduled job looks for answered attempts missing from the ledger. */
const LEDGER_REPAIR_WINDOW_MS = 30 * 24 * 60 * 60_000

/**
 * Finishes payment attempts a crash left part way:
 *
 * - an attempt with the provider's answer but no `Transaction` gets its ledger entry
 *   (unique per attempt, so this can't double it);
 * - an attempt still pending after STUCK_ATTEMPT_AFTER_MS never stored an answer, so
 *   nobody knows if money moved: it becomes `unknown` and support is asked to check
 *   the provider for its idempotency key (until that alert has gone out). Nothing is
 *   retried, credited or refunded on a guess; a late answer still settles it.
 *
 * Run from the scheduled job; safe to run often and concurrently.
 */
export async function settlePaymentAttempts(now = new Date()) {
  const summary = { recorded: 0, unknown: 0 }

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

  const flagged = await PaymentAttempt.updateMany({ status: "pending", createdAt: { $lte: new Date(now.getTime() - STUCK_ATTEMPT_AFTER_MS) } }, { $set: { status: "unknown" } })
  summary.unknown = flagged.modifiedCount

  // Alerts are tracked apart from the status, so one that failed to send goes out on the next run.
  const unalerted = await PaymentAttempt.find({ status: "unknown", alertedAt: { $exists: false } }).lean<PaymentAttemptDoc[]>()
  for (const attempt of unalerted) {
    const what = `${attempt.type === "refund" ? "Refund" : "Charge"} of ${format(money(attempt.amountCents, currencyOf(attempt)))} for ${attempt.subjectReference}`
    const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
    await Promise.all(
      admins.map((a) =>
        notify(a._id, `Check payment ${attempt.subjectReference}`, `${what} (${attempt.provider}, key ${attempt.idempotencyKey}) never recorded an answer. Check the provider, then settle the order by hand.`, "/admin"),
      ),
    )
    await PaymentAttempt.updateOne({ _id: attempt._id, alertedAt: { $exists: false } }, { $set: { alertedAt: new Date() } })
  }
  return summary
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
