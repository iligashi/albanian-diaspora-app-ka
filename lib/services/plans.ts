import "server-only"
import { addDays, startOfDay } from "date-fns"
import { Types } from "mongoose"
import { DEFAULT_CURRENCY } from "../domain/money"
import { MAX_CONSECUTIVE_FAILURES, nextOccurrenceAfter, runAtFor, type PlanInterval, type PlanKind } from "../domain/plans"
import { Plan, type PlanDoc } from "../models"
import { formatDate } from "../utils"
import { AppError, ConflictError, notify, parsePaymentSource } from "./core"

/** Which plan statuses a customer may move a plan from, by target. Cancelled is final. */
const PLAN_MOVES: Record<"active" | "paused" | "cancelled", readonly string[]> = {
  active: ["paused"],
  paused: ["active"],
  cancelled: ["active", "paused"],
}
import { payBill, placeGiftOrder, requestBooking } from "./orders"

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
  bill?: { provider: string; accountNumber: string; amountCents: number }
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
  const plan = await Plan.findOne({ _id: planId, customer: customerId, status: { $ne: "cancelled" } }).lean<PlanDoc>()
  if (!plan) throw new AppError("Plan not found.")
  if (!PLAN_MOVES[status].includes(plan.status)) throw new ConflictError(`This plan is already ${plan.status}. Refresh to see its current state.`)
  const set: Record<string, unknown> = { status }
  if (status === "active") {
    // Resuming skips any occurrences that passed while paused.
    let occurrence = plan.nextOccurrence
    while (runAtFor(plan.kind, occurrence) < new Date()) occurrence = nextOccurrenceAfter(occurrence, plan.interval)
    Object.assign(set, { nextOccurrence: occurrence, nextRunAt: runAtFor(plan.kind, occurrence), consecutiveFailures: 0 })
  }
  // Compare-and-set on the status we read: a cancel in another tab, or the runner
  // pausing the plan after repeated failures, must not be undone by a stale click.
  const res = await Plan.updateOne({ _id: plan._id, status: plan.status }, { $set: set })
  if (res.matchedCount === 0) throw new ConflictError("This plan was just changed, in another tab or by an automatic run. Refresh to see its current state.")
}

async function execute(plan: PlanDoc, occurrence: Date) {
  const customerId = plan.customer.toString()
  const opts = { source: parsePaymentSource(plan.payWith), planId: plan._id }
  const recipientId = plan.recipientId.toString()
  // Gifts and bookings need at least a day's notice; if the runner was down, move to tomorrow.
  const earliest = startOfDay(addDays(new Date(), 1))
  const date = plan.kind === "bill" ? occurrence : occurrence < earliest ? earliest : occurrence

  switch (plan.kind) {
    case "bill":
      return payBill(customerId, {
        recipientId,
        provider: plan.bill!.provider as never,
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

/**
 * Places every order that is due. Each plan is claimed with an atomic update
 * that also moves it to its next occurrence, so overlapping runs (two cron
 * invocations, an admin clicking twice) never place the same order twice.
 */
export async function runDuePlans(now = new Date(), limit = 100) {
  const summary = { ran: 0, succeeded: 0, failed: 0 }
  for (let i = 0; i < limit; i++) {
    const due = await Plan.findOne({ status: "active", nextRunAt: { $lte: now } }).sort({ nextRunAt: 1 }).lean<PlanDoc>()
    if (!due) break
    const following = nextOccurrenceAfter(due.nextOccurrence, due.interval)
    const claimed = await Plan.findOneAndUpdate(
      { _id: due._id, status: "active", nextRunAt: due.nextRunAt },
      { $set: { nextOccurrence: following, nextRunAt: runAtFor(due.kind, following), lastRunAt: now }, $inc: { runs: 1 } },
    ).lean<PlanDoc>()
    if (!claimed) continue // another runner took it

    summary.ran++
    let error: string | undefined
    let reference: string | undefined
    try {
      const order = await execute(claimed, claimed.nextOccurrence)
      if (("paymentStatus" in order ? order.paymentStatus : order.status) === "payment_failed") error = order.events.at(-1)?.note ?? "Payment failed"
      reference = order.reference
    } catch (e) {
      error = e instanceof AppError ? e.message : "Unexpected error"
      if (!(e instanceof AppError)) console.error("[plans] run failed", claimed._id.toString(), e)
    }

    const href = "/plans"
    if (error) {
      summary.failed++
      const failures = claimed.consecutiveFailures + 1
      await Plan.updateOne({ _id: claimed._id }, { $set: { consecutiveFailures: failures, lastResult: error } })
      // Only pause a plan that's still active: the customer may have cancelled or paused it while it ran.
      // The message follows what actually happened, so it never contradicts their change.
      const pauseAttempt = failures >= MAX_CONSECUTIVE_FAILURES ? await Plan.updateOne({ _id: claimed._id, status: "active" }, { $set: { status: "paused" } }) : null
      const paused = (pauseAttempt?.modifiedCount ?? 0) > 0
      const stopped = pauseAttempt !== null && !paused
      await notify(
        claimed.customer,
        paused ? `Plan paused: ${claimed.title}` : `Plan couldn't run: ${claimed.title}`,
        paused
          ? `It failed ${failures} times in a row (${error}). Fix it and resume the plan.`
          : stopped
            ? `${error}.`
            : `${error}. We'll try again next time.`,
        href,
      )
    } else {
      summary.succeeded++
      await Plan.updateOne({ _id: claimed._id }, { $set: { consecutiveFailures: 0, lastResult: `Placed ${reference}` } })
      await notify(claimed.customer, `Done automatically: ${claimed.title}`, `Your recurring plan placed ${reference}.`, href)
    }
  }
  return summary
}

export async function plansFor(customerId: string) {
  return Plan.find({ customer: new Types.ObjectId(customerId), status: { $ne: "cancelled" } }).sort({ status: 1, nextOccurrence: 1 }).lean<PlanDoc[]>()
}
