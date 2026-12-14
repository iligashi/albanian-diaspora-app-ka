import "server-only"
import type { Types } from "mongoose"
import { format, money } from "../domain/money"
import { retryDelayMs } from "../domain/outbox"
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

/**
 * Tells every active admin. Keyed: each admin gets one notice per key, however often
 * it's sent, so concurrent runs and retries after a stop can't repeat an alert.
 */
async function notifyAdmins(title: string, body: string, key: string) {
  const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
  await Promise.all(admins.map((a) => notify(a._id, title, body, "/admin", `${key}:${a._id}`)))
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
    await notifyAdmins(
      `Check payment ${attempt.subjectReference}`,
      `${describe(attempt)} (${attempt.provider}, key ${attempt.idempotencyKey}) never recorded an answer. Check the provider, then settle the order by hand.`,
      `payment-unknown:${attempt._id}`,
    )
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
 * attempt, so an alert that fails to send is retried by the scheduled job, and keyed,
 * so a retry never repeats one that went out.
 */
async function alertResolved(attempt: PaymentAttemptDoc, source?: string) {
  if (!attempt.flaggedUnknownAt || attempt.resolvedAlertAt || (attempt.status !== "succeeded" && attempt.status !== "failed")) return
  await notifyAdmins(
    `Payment ${attempt.subjectReference} ${attempt.status === "succeeded" ? "confirmed" : "failed"}`,
    `${describe(attempt)} was ${attempt.status}${source ? ` according to ${source}` : ""}, after being marked unknown. The order is moved on to match by the scheduled job; check it if it hasn't changed within the hour.`,
    `payment-resolved:${attempt._id}`,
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

/** Tries (claims) before an event is dead-lettered and left to support. */
export const MAX_EVENT_ATTEMPTS = 5
/**
 * How long a claim on an event lasts. The worker holding it renews it as it goes
 * (holdLease), so it only runs out when that worker stopped: a crash or a timeout.
 * The next worker then takes the event over.
 */
export const EVENT_LEASE_MS = 60_000

type Handled = { status: "processed" | "ignored" | "needs_review"; note?: string; attempt?: PaymentAttemptDoc }
/** What became of a claimed event. */
type EventOutcome = Handled["status"] | "failed" | "dead_letter"

/** The time now. A worker reads it at each step: handling, or a whole run, takes a while. */
type Clock = () => Date

/** A clock that reads `now` at first and then moves on in real time (tests start it ahead). */
function clockFrom(now: Date): Clock {
  const startedAt = Date.now()
  return () => new Date(now.getTime() + Date.now() - startedAt)
}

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
 * Claims one event, atomically: a stored or failed one whose next try is due, or one
 * whose worker stopped (its lease has run out), while it has tries left. The claim
 * counts as a try, and its number (`attempts`) identifies it: renewing the lease and
 * recording the outcome are conditional on it, so a worker whose lease ran out can't
 * overwrite what the one that took over recorded.
 */
function claimEvent(now: Date, leaseMs: number, eventId?: Types.ObjectId) {
  return ProviderEvent.findOneAndUpdate(
    {
      ...(eventId && { _id: eventId }),
      signatureVerified: true,
      attempts: { $lt: MAX_EVENT_ATTEMPTS },
      $or: [
        { status: { $in: ["received", "failed"] }, nextAttemptAt: { $lte: now } },
        { status: "processing", leaseUntil: { $lte: now } },
      ],
    },
    { $set: { status: "processing", leaseUntil: new Date(now.getTime() + leaseMs) }, $inc: { attempts: 1 } },
    { new: true, sort: { nextAttemptAt: 1 } },
  ).lean<ProviderEventDoc>()
}

/**
 * Runs `work` for a claim, renewing its lease every third of its length, so handling
 * that runs long isn't taken for a stopped worker. A renewal never shortens the lease,
 * and changes nothing once the claim has been overtaken.
 */
async function holdLease<T>(held: ProviderEventDoc, clock: Clock, leaseMs: number, work: () => Promise<T>): Promise<T> {
  const renewal = setInterval(() => {
    ProviderEvent.updateOne({ _id: held._id, status: "processing", attempts: held.attempts }, { $max: { leaseUntil: new Date(clock().getTime() + leaseMs) } }).catch((error: unknown) =>
      console.error(`[webhooks] couldn't renew the lease on ${held.provider} event ${held.eventId}`, error),
    )
  }, leaseMs / 3)
  try {
    return await work()
  } finally {
    clearInterval(renewal)
  }
}

/**
 * Records a claim's outcome and gives up its lease, if the claim is still the latest.
 * False when its lease ran out and another worker took the event over: that one records it.
 */
async function recordOutcome(held: ProviderEventDoc, set: Record<string, unknown>, unset: string[] = []) {
  const { matchedCount } = await ProviderEvent.updateOne(
    { _id: held._id, status: "processing", attempts: held.attempts },
    { $set: set, $unset: Object.fromEntries(["leaseUntil", ...unset].map((field) => [field, 1])) },
  )
  if (!matchedCount) console.warn(`[webhooks] ${held.provider} event ${held.eventId} was taken over after try ${held.attempts} ran past its lease; the worker that took it records the outcome`)
  return matchedCount === 1
}

/**
 * Handles a claimed event and records what became of it:
 *
 * - handled: processed, ignored, or needs_review (support is alerted);
 * - an error with tries left: failed, tried again after a backoff (retryDelayMs) counted from the failure;
 * - an error on the last try: dead_letter (support is alerted), never tried again by itself.
 *
 * Null when the claim was overtaken (recordOutcome). An alert that fails to send is
 * left to the scheduled job, so it can't change the outcome.
 */
async function handleClaimed(held: ProviderEventDoc, clock: Clock, leaseMs: number): Promise<EventOutcome | null> {
  let handled: Handled
  try {
    handled = await holdLease(held, clock, leaseMs, () => handle(held))
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    const outOfTries = held.attempts >= MAX_EVENT_ATTEMPTS
    const recorded = await recordOutcome(
      held,
      // Backed off from when it failed: handling can take longer than the delay itself.
      outOfTries ? { status: "dead_letter", lastError: message } : { status: "failed", lastError: message, nextAttemptAt: new Date(clock().getTime() + retryDelayMs(held.attempts)) },
    )
    if (!recorded) return null
    if (outOfTries) await alertEventOrLeave(held, alertReason({ status: "dead_letter", attempts: held.attempts, lastError: message }))
    return outOfTries ? "dead_letter" : "failed"
  }

  const recorded = await recordOutcome(
    held,
    { status: handled.status, processedAt: clock(), attempt: handled.attempt?._id, ...(handled.note ? { lastError: handled.note } : {}) },
    handled.note ? [] : ["lastError"],
  )
  if (!recorded) return null
  if (handled.status === "needs_review") await alertEventOrLeave(held, alertReason({ status: "needs_review", attempts: held.attempts, lastError: handled.note }))
  // Best effort here; if it fails, the scheduled job sends it (settlePaymentAttempts).
  if (handled.status === "processed" && handled.attempt) {
    await alertResolved(handled.attempt, `${held.provider} (event ${held.eventId})`).catch((error: unknown) => console.error("[payments] couldn't send a resolved-payment alert; the scheduled job will", error))
  }
  return handled.status
}

/**
 * Applies one stored provider event (roadmap §5.3–5.4), unless another worker holds it.
 * The event is claimed first, under a lease (claimEvent), so the webhook and the
 * scheduled job never handle it at the same time. Handling is also safe to repeat:
 * settling an attempt is conditional and the ledger is unique per attempt, so taking
 * an event over from a worker that stopped part way changes nothing twice.
 *
 * - An attempt still pending or `unknown` is settled with the provider's answer. If it
 *   had been given up as `unknown`, support is told how it ended so the order can be
 *   settled (alertResolved); moving the order on by itself is the outbox's job (tasks 23–24).
 * - An answer that agrees with what we recorded is simply marked processed.
 * - A disagreement (outcome, amount, currency, kind or reference) is never applied:
 *   the event goes to `needs_review` and support is alerted.
 * - An error leaves it `failed`, tried again by the scheduled job after a backoff. After
 *   MAX_EVENT_ATTEMPTS tries it's dead-lettered, and support is alerted.
 *
 * Returns what became of it, or null when it wasn't this call's to handle: another
 * worker holds it, or it's already handled, not due, or out of tries. `now` and
 * `leaseMs` (EVENT_LEASE_MS) are there for tests, to stand in for time passing.
 */
export async function processProviderEvent(eventId: Types.ObjectId, { now = new Date(), leaseMs = EVENT_LEASE_MS }: { now?: Date; leaseMs?: number } = {}) {
  const clock = clockFrom(now)
  const held = await claimEvent(clock(), leaseMs, eventId)
  return held ? handleClaimed(held, clock, leaseMs) : null
}

/** Why support is asked to look at an event: the same text whether it's sent at once or by the scheduled job. */
function alertReason(event: { status: string; attempts: number; lastError?: string | null }) {
  return event.status === "dead_letter" ? `Gave up after ${event.attempts} tries: ${event.lastError ?? "no error recorded"}` : (event.lastError ?? "Needs review")
}

/**
 * Tells support about an event a person has to look at. Each admin's notice is keyed by
 * the event, so it's delivered once however often this runs: from concurrent runs, or
 * again after a stop between sending it and marking it sent (`alertedAt`).
 */
async function alertEvent(event: Pick<ProviderEventDoc, "_id" | "provider" | "eventId" | "type">, why: string) {
  await notifyAdmins(`Check ${event.provider} event ${event.eventId}`, `${event.type}: ${why}`, `provider-event:${event._id}`)
  await ProviderEvent.updateOne({ _id: event._id, alertedAt: { $exists: false } }, { $set: { alertedAt: new Date() } })
}

/** alertEvent, with a failure left to the scheduled job: it sends whatever wasn't marked sent. */
async function alertEventOrLeave(event: ProviderEventDoc, why: string) {
  await alertEvent(event, why).catch((error: unknown) => console.error(`[webhooks] couldn't alert support about ${event.provider} event ${event.eventId}; the scheduled job will`, error))
}

/**
 * Events stored before leases have no `nextAttemptAt`, and those out of tries were left
 * as they were: `failed`, or still `received` if the worker on the last try stopped
 * before recording anything (the old claim didn't change the status). This brings them
 * into the scheme above. Indexed and idempotent; it can go once every deployment has run it.
 */
async function adoptPreLeaseEvents(now: Date) {
  await ProviderEvent.updateMany({ status: { $in: ["received", "failed"] }, nextAttemptAt: { $exists: false } }, { $set: { nextAttemptAt: now } })
  await ProviderEvent.updateMany({ status: { $in: ["received", "failed"] }, attempts: { $gte: MAX_EVENT_ATTEMPTS } }, { $set: { status: "dead_letter" } })
}

const COUNTED_AS = { processed: "processed", ignored: "ignored", needs_review: "needsReview", failed: "failed", dead_letter: "deadLettered" } as const satisfies Record<EventOutcome, string>

/**
 * The inbox's worker, run from the scheduled job; safe to run often and concurrently.
 * It claims due events one at a time (claimEvent), so concurrent runs share them out
 * instead of handling any twice: events stored but never handled (the webhook's own
 * try stopped), failed ones whose backoff has passed, and ones whose worker stopped
 * part way. Then it dead-letters events whose last try stopped part way, and sends
 * any alert that didn't go out.
 */
export async function retryProviderEvents(now = new Date(), limit = 100) {
  // Read at each claim, so a claim late in a long run still gets a full lease.
  const clock = clockFrom(now)
  await adoptPreLeaseEvents(clock())
  const summary = { processed: 0, ignored: 0, needsReview: 0, failed: 0, deadLettered: 0 }
  for (let claimed = 0; claimed < limit; claimed++) {
    const held = await claimEvent(clock(), EVENT_LEASE_MS)
    if (!held) break
    try {
      const outcome = await handleClaimed(held, clock, EVENT_LEASE_MS)
      if (outcome) summary[COUNTED_AS[outcome]]++
    } catch (error) {
      // One event can't stop the rest: its lease runs out, and a later run takes it over.
      console.error(`[webhooks] ${held.provider} event ${held.eventId} stopped part way; a later run takes it over`, error)
    }
  }

  // A worker that stopped during an event's last try left it processing, out of tries.
  const stopped = await ProviderEvent.updateMany(
    { status: "processing", leaseUntil: { $lte: clock() }, attempts: { $gte: MAX_EVENT_ATTEMPTS } },
    { $set: { status: "dead_letter", lastError: "The last try stopped part way (a crash or a timeout)" }, $unset: { leaseUntil: 1 } },
  )
  summary.deadLettered += stopped.modifiedCount

  // Alerts that didn't go out, or weren't marked sent. Keyed, so none reaches anyone twice.
  const unalerted = await ProviderEvent.find({ status: { $in: ["needs_review", "dead_letter"] }, alertedAt: { $exists: false } }).lean<ProviderEventDoc[]>()
  for (const event of unalerted) await alertEventOrLeave(event, alertReason(event))
  return summary
}
