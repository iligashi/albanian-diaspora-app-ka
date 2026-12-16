import "server-only"
import { addDays, startOfDay } from "date-fns"
import { Types, type Model } from "mongoose"
import { DEFAULT_CURRENCY } from "../domain/money"
import { MAX_CONSECUTIVE_FAILURES, nextOccurrenceAfter, runAtFor, type PlanInterval, type PlanKind } from "../domain/plans"
import { Bill, Booking, GiftOrder, Plan, PlanRun, type PlanDoc, type PlanRunDoc } from "../models"
import { formatDate } from "../utils"
import { AppError, ConflictError, notify, parsePaymentSource } from "./core"
import { payBill, placeGiftOrder, requestBooking } from "./orders"
import { log } from "../log"

/** Which plan statuses a customer may move a plan from, by target. Cancelled is final. */
const PLAN_MOVES: Record<"active" | "paused" | "cancelled", readonly string[]> = {
  active: ["paused"],
  paused: ["active"],
  cancelled: ["active", "paused"],
}

/**
 * Recurring plans: "pay Mom's electricity every month", "a cleaner every two
 * weeks", "flowers on her birthday every year". The first order is placed by
 * the customer as usual; the plan then places the following ones.
 */

type PlanInput = {
  kind: PlanKind
  title: string
  recipientId: string
  interval: PlanInterval
  payWith: string
  /** The checkout's idempotency key: a retried checkout returns the plan it already made. */
  checkoutKey?: string
  /** Date of the order the customer just placed; the plan starts from the next one. */
  firstOccurrence: Date
  bill?: { provider: string; providerName?: string; accountNumber: string; amountCents: number }
  gift?: { productId: string; quantity: number; message?: string }
  booking?: { offeringId: string; timeSlot: string; notes?: string }
}

export async function createPlan(customerId: string, input: PlanInput) {
  const madeBefore = () => (input.checkoutKey ? Plan.findOne({ customer: customerId, checkoutKey: input.checkoutKey }) : null)
  const existing = await madeBefore()
  if (existing) return existing
  const active = await Plan.countDocuments({ customer: customerId, status: { $ne: "cancelled" } })
  if (active >= 30) throw new AppError("You can have up to 30 recurring plans.")
  const nextOccurrence = nextOccurrenceAfter(input.firstOccurrence, input.interval)
  try {
    return await newPlan(customerId, input, nextOccurrence)
  } catch (error) {
    // The same checkout, retried at the same moment, made it first.
    const made = await madeBefore()
    if (made) return made
    throw error
  }
}

function newPlan(customerId: string, input: PlanInput, nextOccurrence: Date) {
  return Plan.create({
    customer: customerId,
    checkoutKey: input.checkoutKey,
    // Every order a plan places is priced in euros today (see lib/domain/money.ts).
    currency: DEFAULT_CURRENCY,
    kind: input.kind,
    title: input.title,
    recipientId: input.recipientId,
    interval: input.interval,
    payWith: input.payWith,
    nextOccurrence,
    nextRunAt: runAtFor(input.kind, nextOccurrence),
    bill: input.bill,
    gift: input.gift,
    booking: input.booking,
  })
}

export async function setPlanStatus(customerId: string, planId: string, status: "active" | "paused" | "cancelled") {
  const plan = await Plan.findOne({ _id: planId, customer: customerId }).lean<PlanDoc>()
  if (!plan) throw new AppError("Plan not found.")
  // A cancelled plan is final, and no longer listed: a change from a stale tab, or one racing
  // the cancel, is told it was cancelled, not that the plan is gone (it can move nowhere).
  if (!PLAN_MOVES[status].includes(plan.status)) throw new ConflictError(`This plan is already ${plan.status}. Refresh to see its current state.`)
  const set: Record<string, unknown> = { status }
  if (status === "active") {
    // Resuming skips any occurrences that passed while paused.
    let occurrence = plan.nextOccurrence
    while (runAtFor(plan.kind, occurrence) < new Date()) occurrence = nextOccurrenceAfter(occurrence, plan.interval)
    Object.assign(set, { nextOccurrence: occurrence, nextRunAt: runAtFor(plan.kind, occurrence), consecutiveFailures: 0, resumedAt: new Date(), carriedFailures: 0 })
  }
  // Compare-and-set on the status we read: a cancel in another tab, or the runner
  // pausing the plan after repeated failures, must not be undone by a stale click.
  const res = await Plan.updateOne({ _id: plan._id, status: plan.status }, { $set: set })
  if (res.matchedCount === 0) throw new ConflictError("This plan was just changed, in another tab or by an automatic run. Refresh to see its current state.")
}

/**
 * How long a runner holds an occurrence while it places its order. Placing takes
 * seconds; a run still unfinished after this stopped part way, and the next runner
 * takes it over.
 */
export const PLAN_RUN_LEASE_MS = 10 * 60_000

/** The idempotency key of the order a run places: placing it again finds that order instead of making a second. */
const orderKeyOf = (run: { _id: Types.ObjectId }) => `plan_run_${run._id}`

type RunOutcome = { outcome: "placed" | "failed" | "skipped"; order?: Types.ObjectId; reference?: string; error?: string }
type PlacedOrder = { _id: Types.ObjectId; reference: string; status?: string; paymentStatus?: string; events: Array<{ note?: string | null }> }
type RunSummary = { ran: number; succeeded: number; failed: number; skipped: number; resumed: number }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ORDER_MODELS: Record<PlanKind, Model<any>> = { bill: Bill, gift: GiftOrder, booking: Booking }

async function execute(plan: PlanDoc, occurrence: Date, idempotencyKey: string) {
  const customerId = plan.customer.toString()
  const opts = { source: parsePaymentSource(plan.payWith), planId: plan._id, idempotencyKey }
  const recipientId = plan.recipientId.toString()
  // Gifts and bookings need at least a day's notice; if the runner was down, move to tomorrow.
  const earliest = startOfDay(addDays(new Date(), 1))
  const date = plan.kind === "bill" ? occurrence : occurrence < earliest ? earliest : occurrence

  switch (plan.kind) {
    case "bill":
      return payBill(customerId, {
        recipientId,
        provider: plan.bill!.provider as never,
        otherProvider: plan.bill!.providerName ?? undefined,
        accountNumber: plan.bill!.accountNumber!,
        amount: plan.bill!.amountCents!,
        period: formatDate(occurrence),
      }, opts)
    case "gift":
      return placeGiftOrder(customerId, {
        recipientId,
        productId: plan.gift!.productId!.toString(),
        quantity: plan.gift!.quantity ?? 1,
        deliveryDate: date,
        message: plan.gift!.message ?? undefined,
      }, opts)
    case "booking":
      return requestBooking(customerId, {
        recipientId,
        offeringId: plan.booking!.offeringId!.toString(),
        date,
        timeSlot: plan.booking!.timeSlot as never,
        notes: plan.booking!.notes ?? undefined,
      }, opts)
  }
}

/** The order a run placed, if an earlier attempt got that far. */
function orderPlacedBy(plan: PlanDoc, run: PlanRunDoc) {
  return ORDER_MODELS[plan.kind].findOne({ customer: plan.customer, idempotencyKey: orderKeyOf(run) }).lean<PlacedOrder>()
}

function outcomeOf(order: PlacedOrder): RunOutcome {
  if ((order.paymentStatus ?? order.status) === "payment_failed") {
    return { outcome: "failed", order: order._id, reference: order.reference, error: order.events.at(-1)?.note ?? "Payment failed" }
  }
  // Placed: its payment settles like any order's (lib/services/payment-records.ts, the outbox).
  return { outcome: "placed", order: order._id, reference: order.reference }
}

/** Places a run's order, or finds the one an earlier attempt placed. */
async function placeOccurrence(plan: PlanDoc, run: PlanRunDoc): Promise<RunOutcome> {
  const placed = await orderPlacedBy(plan, run)
  if (placed) return outcomeOf(placed)
  // Not placed yet, and the customer paused or cancelled the plan since: their latest word wins.
  if (plan.status !== "active") return { outcome: "skipped", error: `The plan was ${plan.status} before this order was placed.` }
  try {
    return outcomeOf(await execute(plan, run.occurrence, orderKeyOf(run)))
  } catch (e) {
    // An error after the order was written (a lost reply, another runner) still placed it.
    const placedAnyway = await orderPlacedBy(plan, run)
    if (placedAnyway) return outcomeOf(placedAnyway)
    if (!(e instanceof AppError)) log.error("plans", "run failed", { plan: plan._id.toString(), error: e })
    return { outcome: "failed", error: e instanceof AppError ? e.message : "Unexpected error" }
  }
}

/**
 * Failed runs in a row, newest occurrence first, since the customer last resumed the
 * plan. A streak that reaches back past the plan's first run continues the count it had
 * before runs were recorded (`carriedFailures`).
 */
async function failuresInARow(plan: PlanDoc) {
  const recent = await PlanRun.find({ plan: plan._id, outcome: { $in: ["placed", "failed"] }, ...(plan.resumedAt && { recordedAt: { $gt: plan.resumedAt } }) })
    .sort({ occurrence: -1 })
    .limit(MAX_CONSECUTIVE_FAILURES)
    .select("outcome")
    .lean()
  const lastPlaced = recent.findIndex((r) => r.outcome === "placed")
  if (lastPlaced !== -1) return lastPlaced
  const wholeHistory = recent.length < MAX_CONSECUTIVE_FAILURES
  return wholeHistory ? recent.length + (plan.carriedFailures ?? 0) : recent.length
}

/** Keeps a plan's failure count from before runs were recorded, before its first run replaces the count. Once per plan. */
async function carryFailureCount(plan: PlanDoc) {
  if (typeof plan.carriedFailures === "number") return
  await Plan.updateOne({ _id: plan._id, carriedFailures: { $exists: false } }, { $set: { carriedFailures: plan.consecutiveFailures ?? 0 } })
}

/**
 * Updates the plan from a run's outcome and tells the customer. Safe to repeat: the
 * failure count is worked out from the plan's runs, a pause records the run that
 * caused it, and the notice is keyed by run.
 */
async function settle(plan: PlanDoc, run: PlanRunDoc) {
  if (run.outcome === "skipped") return // the customer stopped the plan: nothing to count or tell
  const failures = await failuresInARow(plan)
  const href = "/plans"
  const notice = `plan_run_${run._id}`
  if (run.outcome === "placed") {
    await Plan.updateOne({ _id: plan._id }, { $set: { consecutiveFailures: failures, lastResult: `Placed ${run.reference}` } })
    await notify(plan.customer, `Done automatically: ${plan.title}`, `Your recurring plan placed ${run.reference}.`, href, notice)
    return
  }
  await Plan.updateOne({ _id: plan._id }, { $set: { consecutiveFailures: failures, lastResult: run.error } })
  // Only pause a plan that's still active: the customer may have cancelled or paused it while it ran.
  if (failures >= MAX_CONSECUTIVE_FAILURES) await Plan.updateOne({ _id: plan._id, status: "active" }, { $set: { status: "paused", pausedByRun: run._id } })
  const current = (await Plan.findById(plan._id).select("status pausedByRun").lean())!
  const pausedByThis = current.status === "paused" && String(current.pausedByRun) === String(run._id)
  // The message follows what actually happened, so it never contradicts the customer's own change.
  await notify(
    plan.customer,
    pausedByThis ? `Plan paused: ${plan.title}` : `Plan couldn't run: ${plan.title}`,
    pausedByThis
      ? `It failed ${failures} times in a row (${run.error}). Fix it and resume the plan.`
      : current.status === "active"
        ? `${run.error}. We'll try again next time.`
        : `${run.error}.`,
    href,
    notice,
  )
}

/**
 * Takes a run's lease and carries it as far as it goes: its order placed (or found),
 * the outcome recorded, the plan updated and the customer told. Every step can be
 * repeated, so a run that stopped part way is finished by a later one. Returns false
 * when another runner holds it.
 */
async function carryOut(run: PlanRunDoc, now: Date, summary: RunSummary) {
  const held = await PlanRun.findOneAndUpdate(
    { _id: run._id, status: { $in: ["claimed", "recorded"] }, leaseUntil: { $lte: now } },
    { $set: { leaseUntil: new Date(now.getTime() + PLAN_RUN_LEASE_MS) }, $inc: { attempts: 1 } },
    { new: true },
  ).lean<PlanRunDoc>()
  if (!held) return false
  const plan = await Plan.findById(held.plan).lean<PlanDoc>()
  if (!plan) {
    await PlanRun.updateOne({ _id: held._id }, { $set: { status: "done", outcome: "skipped", error: "Plan not found", completedAt: new Date() } })
    return false
  }

  let recorded: PlanRunDoc | null = held
  if (held.status === "claimed") {
    const outcome = await placeOccurrence(plan, held)
    // Recorded only by the runner holding the latest lease (`attempts`): one whose lease ran out can't overwrite it.
    recorded = await PlanRun.findOneAndUpdate({ _id: held._id, status: "claimed", attempts: held.attempts }, { $set: { status: "recorded", recordedAt: new Date(), ...outcome } }, { new: true }).lean<PlanRunDoc>()
    if (!recorded) return false
  }
  await settle(plan, recorded)
  await PlanRun.updateOne({ _id: held._id, status: "recorded" }, { $set: { status: "done", completedAt: new Date() } })

  summary.ran++
  summary[recorded.outcome === "placed" ? "succeeded" : recorded.outcome === "failed" ? "failed" : "skipped"]++
  return true
}

/** carryOut, with an error left for the next run to finish (the lease runs out), so one run can't stop the rest. */
async function carryOutOrLeave(run: PlanRunDoc, now: Date, summary: RunSummary) {
  try {
    return await carryOut(run, now, summary)
  } catch (error) {
    log.error("plans", "a run stopped part way; a later run finishes it", { run: run._id, error })
    return false
  }
}

/** The run for a plan's next occurrence: recorded now, or already by another runner (or one that stopped part way). */
async function recordOccurrence(plan: PlanDoc, now: Date) {
  const occurrence = { plan: plan._id, occurrence: plan.nextOccurrence }
  try {
    return (await PlanRun.create({ ...occurrence, customer: plan.customer, leaseUntil: now })).toObject() as PlanRunDoc
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error
    return (await PlanRun.findOne(occurrence).lean<PlanRunDoc>())!
  }
}

/**
 * Places every order that is due (review finding DC-003). For each due plan:
 *
 * 1. its occurrence is recorded as a `PlanRun` (unique per plan and occurrence);
 * 2. the plan moves on to its next date (compare-and-set, once);
 * 3. the run is carried out under a lease: order placed with the run's key, outcome
 *    recorded, plan updated, customer told.
 *
 * Whatever stops a run part way, its occurrence is already recorded: runs left
 * unfinished are carried out first on the next invocation, once their lease is free,
 * and never place a second order. Overlapping invocations (two cron calls, an admin
 * clicking twice) share the work through the leases.
 */
export async function runDuePlans(now = new Date(), limit = 100) {
  const summary: RunSummary = { ran: 0, succeeded: 0, failed: 0, skipped: 0, resumed: 0 }
  const unfinished = await PlanRun.find({ status: { $in: ["claimed", "recorded"] }, leaseUntil: { $lte: now } }).sort({ occurrence: 1 }).limit(limit).lean<PlanRunDoc[]>()
  for (const run of unfinished) if (await carryOutOrLeave(run, now, summary)) summary.resumed++

  for (let i = 0; i < limit; i++) {
    const due = await Plan.findOne({ status: "active", nextRunAt: { $lte: now } }).sort({ nextRunAt: 1 }).lean<PlanDoc>()
    if (!due) break
    await carryFailureCount(due)
    const run = await recordOccurrence(due, now)
    const following = nextOccurrenceAfter(due.nextOccurrence, due.interval)
    await Plan.updateOne(
      { _id: due._id, status: "active", nextRunAt: due.nextRunAt },
      { $set: { nextOccurrence: following, nextRunAt: runAtFor(due.kind, following), lastRunAt: now }, $inc: { runs: 1 } },
    )
    await carryOutOrLeave(run, now, summary)
  }
  return summary
}

export async function plansFor(customerId: string) {
  return Plan.find({ customer: new Types.ObjectId(customerId), status: { $ne: "cancelled" } }).sort({ status: 1, nextOccurrence: 1 }).lean<PlanDoc[]>()
}
