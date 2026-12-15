import "server-only"
import type { Model, Types } from "mongoose"
import { aggregateName } from "../domain/outbox"
import { assertTransition, giftPaymentMachine, MAX_REFUND_TRIES, REFUND_STATUSES, refundMachine, TransitionError, type RefundStatus } from "../domain/workflow"
import { Bill, Booking, GiftOrder, User, type SubjectKind } from "../models"
import { formatMoney } from "../money"
import { AppError, currencyOf, notify, notifyAdmins, refund, transition } from "./core"
import { dispatchSoon } from "./outbox-relay"

/**
 * Refunds as a process of their own (task 25, refundMachine in lib/domain/workflow.ts).
 *
 * The order change that refunds opens the refund in its own update and writes a
 * `<order>.refund_pending` event (transition() in core.ts). That event is handled by
 * the outbox worker, right away by the request that made the change (dispatchSoon)
 * and later by the scheduled job: each try either completes the refund, or counts a
 * failed try and is retried with backoff. After MAX_REFUND_TRIES the refund fails, the
 * customer is told it's delayed and support is alerted, once each. Support retries it
 * from /admin/refunds, which writes a new `refund_pending` event.
 *
 * Every step is safe to repeat and to run twice at once: refund() moves the money at
 * most once however often it's asked (DC-001), status changes are compare-and-set, and
 * every notice is keyed.
 */

/** An order that may owe a refund, as far as refunds are concerned. */
type RefundableDoc = {
  _id: Types.ObjectId
  reference: string
  customer: Types.ObjectId
  totalCents: number
  currency?: string | null
  refundStatus?: RefundStatus | null
  refundTries?: number | null
  refundError?: string | null
  paymentStatus?: string
  events: Array<{ status: string; machine?: string | null; correlationId?: string | null }>
  updatedAt?: Date
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ORDERS: Record<SubjectKind, { model: Model<any>; label: string; href: (id: string) => string }> = {
  bill: { model: Bill, label: "Bill", href: (id) => `/bills/${id}` },
  gift: { model: GiftOrder, label: "Gift", href: (id) => `/gifts/orders/${id}` },
  booking: { model: Booking, label: "Booking", href: (id) => `/services/bookings/${id}` },
}

const KIND_OF_AGGREGATE = Object.fromEntries(Object.entries(ORDERS).map(([kind, { model }]) => [aggregateName(model.modelName), kind as SubjectKind]))

/** The outbox events that ask for a refund to be tried: one per order kind. */
export const REFUND_REQUESTED = Object.keys(KIND_OF_AGGREGATE).map((aggregate) => `${aggregate}.${refundMachine.initial}`)

/** The order kind behind an outbox aggregate (`gift_order` → `gift`). */
export function refundKindOf(aggregate: string): SubjectKind {
  const kind = KIND_OF_AGGREGATE[aggregate]
  if (!kind) throw new Error(`No refunds for ${aggregate}`)
  return kind
}

/**
 * The request this refund is on: the change that opened it, or support's latest retry.
 * Its correlation id ties the tries to that change in the ledger and keys the notices,
 * so every caller agrees on it, whoever handles the try.
 */
function refundRequestOf(order: RefundableDoc) {
  const opened = [...order.events].reverse().find((e) => e.machine === refundMachine.key && e.status === refundMachine.initial)
  return opened?.correlationId ?? `refund:${order._id}`
}

async function load(kind: SubjectKind, id: Types.ObjectId | string) {
  return ORDERS[kind].model.findById(id).lean<RefundableDoc>()
}

export type RefundTry = { status: RefundStatus | null; error?: string }

/**
 * Tries an order's open refund once. The money comes back and the refund completes,
 * or the try is counted, and once the tries run out the refund fails. Anything but a
 * pending refund is left as it is, apart from making sure its notices went out.
 */
export async function tryRefund(kind: SubjectKind, id: Types.ObjectId | string): Promise<RefundTry> {
  const order = await load(kind, id)
  if (!order?.refundStatus) return { status: null }
  if (order.refundStatus !== "refund_pending") return announce(kind, order)
  const request = refundRequestOf(order)

  let error: string | undefined
  try {
    if ((await refund(kind, order._id, request)) === "none") error = "No successful payment was found to refund."
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  if (!error) return finish(kind, order, "refund_completed", request)

  const counted = await ORDERS[kind].model
    .findOneAndUpdate({ _id: order._id, refundStatus: "refund_pending" }, { $inc: { refundTries: 1 }, $set: { refundError: error.slice(0, 500) } }, { returnDocument: "after" })
    .lean<RefundableDoc>()
  // Settled by someone else meanwhile.
  if (!counted) return announce(kind, (await load(kind, order._id))!)
  if ((counted.refundTries ?? 0) < MAX_REFUND_TRIES) return { status: "refund_pending", error }
  return finish(kind, counted, "refund_failed", request)
}

/** Completes or fails the refund (compare-and-set: one caller wins), then sends its notices. */
async function finish(kind: SubjectKind, order: RefundableDoc, to: "refund_completed" | "refund_failed", correlationId: string) {
  // A gift's payment becomes refunded in the same update, once the money is back.
  const gift = kind === "gift" && to === "refund_completed" && order.paymentStatus === "paid"
  if (gift) assertTransition(giftPaymentMachine, "paid", "refunded", "system")
  try {
    await transition({
      model: ORDERS[kind].model,
      machine: refundMachine,
      field: "refundStatus",
      doc: order,
      to,
      actor: "system",
      correlationId,
      ...(gift && { where: { paymentStatus: "paid" }, set: { paymentStatus: "refunded" }, alsoRecord: [{ machine: giftPaymentMachine, status: "refunded" }] }),
    })
  } catch (error) {
    // Another try finished it first: report what it found.
    if (!(error instanceof TransitionError && error.code === "stale_state")) throw error
  }
  return announce(kind, (await load(kind, order._id))!)
}

/**
 * Tells the customer the refund completed, or that it's delayed and support that it
 * failed. Keyed, so sending again after a stop, or from a second caller, repeats nothing.
 */
async function announce(kind: SubjectKind, order: RefundableDoc): Promise<RefundTry> {
  const { label, href } = ORDERS[kind]
  const id = order._id.toString()
  if (order.refundStatus === "refund_completed") {
    const amount = formatMoney(order.totalCents, currencyOf(order))
    await notify(order.customer, `${label} ${order.reference}: refunded`, `Your refund of ${amount} has gone through.`, href(id), `refund-completed:${id}`)
  } else if (order.refundStatus === "refund_failed") {
    const request = refundRequestOf(order)
    await notify(
      order.customer,
      `${label} ${order.reference}: refund delayed`,
      "We couldn't complete your refund yet. Our support team is on it and will be in touch.",
      href(id),
      `refund-delayed:${request}`,
    )
    await notifyAdmins(
      `Refund failed: ${order.reference}`,
      `The refund for ${order.reference} failed ${order.refundTries ?? MAX_REFUND_TRIES} times. Last error: ${order.refundError ?? "unknown"}. Check it with the payment provider, then retry it, or refund the customer another way.`,
      `refund-failed:${request}`,
      "/admin/refunds",
    )
  }
  return { status: order.refundStatus ?? null, error: order.refundError ?? undefined }
}

/**
 * Tries the refund a change just opened now, rather than at the next scheduled run, by
 * handling the order's events at once. A failed try is retried by the outbox worker.
 * Returns the order as it stands afterwards.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function refundNow<D>(model: Model<any>, id: Types.ObjectId | string): Promise<D> {
  await dispatchSoon(model, id)
  return (await model.findById(id).lean<D>())!
}

/**
 * Support reopens a failed refund, saying why (kept on the order's history). It gets
 * MAX_REFUND_TRIES new tries, the first one now. Returns how that try went.
 */
export async function retryRefund(adminId: string, kind: SubjectKind, id: string, reason: string): Promise<RefundTry> {
  const { model } = ORDERS[kind]
  const order = await load(kind, id)
  if (!order) throw new AppError("Order not found.")
  if (!order.refundStatus) throw new AppError("This order doesn't owe a refund.")
  await transition({ model, machine: refundMachine, field: "refundStatus", doc: order, to: "refund_pending", actor: "admin", by: adminId, note: reason, set: { refundTries: 0, refundError: null } })
  const after = await refundNow<RefundableDoc>(model, order._id)
  return { status: after.refundStatus ?? null, error: after.refundError ?? undefined }
}

/** Refund states support needs to see: still being tried, or failed. */
const OPEN_REFUND = REFUND_STATUSES.filter((s) => s !== "refund_completed")

export type OpenRefund = {
  kind: SubjectKind
  id: string
  reference: string
  customer: string
  amount: string
  status: RefundStatus
  tries: number
  error?: string
  updatedAt?: Date
}

/** Refunds that haven't completed, failed ones first, for support (/admin/refunds). Bounded per order kind. */
export async function openRefunds(limit = 100): Promise<OpenRefund[]> {
  const found = await Promise.all(
    (Object.keys(ORDERS) as SubjectKind[]).map(async (kind) => {
      const docs = await ORDERS[kind].model
        .find({ refundStatus: { $in: OPEN_REFUND } })
        .select("reference customer totalCents currency refundStatus refundTries refundError updatedAt")
        .sort({ updatedAt: 1 })
        .limit(limit)
        .lean<RefundableDoc[]>()
      return docs.map((d) => ({ kind, doc: d }))
    }),
  )
  const all = found.flat()
  const customers = new Map(
    (await User.find({ _id: { $in: all.map((r) => r.doc.customer) } }).select("firstName lastName email").lean()).map((u) => [
      u._id.toString(),
      `${u.firstName} ${u.lastName} · ${u.email}`,
    ]),
  )
  return all
    .map(({ kind, doc }) => ({
      kind,
      id: doc._id.toString(),
      reference: doc.reference,
      customer: customers.get(doc.customer.toString()) ?? "Deleted account",
      amount: formatMoney(doc.totalCents, currencyOf(doc)),
      status: doc.refundStatus!,
      tries: doc.refundTries ?? 0,
      error: doc.refundError ?? undefined,
      updatedAt: doc.updatedAt,
    }))
    .sort((a, b) => Number(b.status === "refund_failed") - Number(a.status === "refund_failed") || (a.updatedAt?.getTime() ?? 0) - (b.updatedAt?.getTime() ?? 0))
}
