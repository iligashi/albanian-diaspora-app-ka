import "server-only"
import { subHours } from "date-fns"
import { isValidObjectId, type Types } from "mongoose"
import {
  ACCEPT_BY_LOCAL_HOUR,
  ACCEPT_WITHIN_HOURS,
  currentDeadline,
  DELIVER_BY_LOCAL_HOUR,
  DISPATCH_BY_LOCAL_HOUR,
  lastDeliveryDayPastCutoff,
  missedDeadline,
} from "../domain/deadlines"
import type { PhotoConcern } from "../domain/photo-checks"
import { OPEN_FULFILMENT, type FulfilmentStatus, type GiftPaymentStatus, type RefundStatus } from "../domain/workflow"
import { Booking, GiftOrder, Media, Transaction, User, Vendor, type BookingDoc, type GiftOrderDoc } from "../models"
import { recordView, type AuditActor } from "./audit"
import { vendorNamesFor } from "../order-names"
import { OPEN_GIFT } from "../queries"

export const GIFT_ORDER_VIEWS = ["attention", "open", "all"] as const
export type GiftOrderView = (typeof GIFT_ORDER_VIEWS)[number]

const PAGE_SIZE = 100

export type AttentionReason = "shop_suspended" | "exception" | "refund_failed" | "refund_pending" | "not_delivered" | "not_dispatched" | "not_accepted"

type AttentionInput = {
  paymentStatus: GiftPaymentStatus
  fulfilmentStatus?: FulfilmentStatus | null
  refundStatus?: RefundStatus | null
  deliveryDate: Date
  createdAt: Date
  vendor: Types.ObjectId
  events?: Array<{ status: string; at?: Date | null }>
}

const MISSED: Record<NonNullable<ReturnType<typeof missedDeadline>>, AttentionReason> = {
  acceptance: "not_accepted",
  dispatch: "not_dispatched",
  delivery: "not_delivered",
}

/**
 * Cancelled or rejected, yet the money still counts as paid: the refund is still being
 * tried, or it failed (lib/services/refunds.ts). Also catches refunds from before they
 * were tracked, which have no refund status.
 */
const REFUND_PENDING = { fulfilmentStatus: { $in: ["rejected", "cancelled"] }, paymentStatus: "paid" }

/**
 * Why an order needs support, or null when it's on track. Checked in order of
 * urgency: a suspended shop can't act at all, a reported problem or a stuck refund
 * is already hurting the family, a missed deadline (lib/domain/deadlines.ts) is a warning.
 */
export function attentionReason(order: AttentionInput, inactiveVendors: Set<string>, now: Date): AttentionReason | null {
  const step = order.fulfilmentStatus
  if (step && (step === "rejected" || step === "cancelled") && order.paymentStatus === "paid") {
    return order.refundStatus === "refund_pending" ? "refund_pending" : "refund_failed"
  }
  if (!step || !(OPEN_FULFILMENT as readonly string[]).includes(step)) return null
  if (inactiveVendors.has(order.vendor.toString())) return "shop_suspended"
  if (step === "exception") return "exception"
  const missed = missedDeadline(order, now)
  return missed ? MISSED[missed] : null
}

/**
 * A database filter for orders that may need attention, so the queue doesn't load
 * every open order. It may over-include ("12h after payment" is measured from
 * creation, which is never after payment), never under-include; `attentionReason`
 * makes the exact call.
 */
function attentionCandidates(inactiveVendorIds: Types.ObjectId[], now: Date) {
  return {
    $or: [
      { ...OPEN_GIFT, vendor: { $in: inactiveVendorIds } },
      { fulfilmentStatus: "exception" },
      REFUND_PENDING,
      ...lateCandidates(now).$or,
    ],
  }
}

/** Open orders whose current deadline may have passed (same caveat); the escalation job checks them exactly. */
export function lateCandidates(now: Date): { $or: Record<string, unknown>[] } {
  const pastCutoff = (hour: number) => ({ deliveryDate: { $lte: lastDeliveryDayPastCutoff(hour, now) } })
  return {
    $or: [
      { fulfilmentStatus: "pending_acceptance", createdAt: { $lt: subHours(now, ACCEPT_WITHIN_HOURS) } },
      { fulfilmentStatus: "pending_acceptance", ...pastCutoff(ACCEPT_BY_LOCAL_HOUR) },
      { fulfilmentStatus: { $in: ["accepted", "preparing", "ready"] }, ...pastCutoff(DISPATCH_BY_LOCAL_HOUR) },
      { fulfilmentStatus: "dispatched", ...pastCutoff(DELIVER_BY_LOCAL_HOUR) },
    ],
  }
}

/**
 * Turns the support search box into a filter: an email finds that customer's orders,
 * anything else is the start of a reference, with or without its GF- prefix. Input is reduced to safe characters
 * before it reaches a regex, so it can't inject operators or blow up the matcher.
 */
async function searchFilter(q: string | undefined) {
  const term = q?.trim().slice(0, 80)
  if (!term) return {}
  if (term.includes("@")) {
    const customer = await User.findOne({ email: term.toLowerCase() }).select("_id").lean()
    return { customer: customer?._id ?? null }
  }
  const reference = term.toUpperCase().replace(/[^A-Z0-9-]/g, "")
  if (!reference) return { _id: null }
  // "GF-WG2F" and just "WG2F" both find GF-WG2FAF: people often copy the code without its prefix.
  return { reference: { $regex: reference.includes("-") ? `^${reference}` : `^GF-${reference}` } }
}

export async function findGiftOrders(opts: { view: GiftOrderView; q?: string; now?: Date }) {
  const now = opts.now ?? new Date()
  const inactive = await Vendor.find({ status: { $ne: "approved" } }).select("_id").lean()
  const inactiveVendors = new Set(inactive.map((v) => v._id.toString()))

  // Candidates for attentionReason. The exact rule is applied below, *before* the page
  // limit, so false candidates can never push a flagged order off the page.
  const filter: Record<string, unknown> = {
    ...(await searchFilter(opts.q)),
    ...(opts.view === "open" && OPEN_GIFT),
    ...(opts.view === "attention" && attentionCandidates(inactive.map((v) => v._id), now)),
  }

  // The attention view is bounded by open orders, so it is filtered in full and then
  // paged; the other views page in the database.
  const query = GiftOrder.find(filter)
    .sort(opts.view === "all" ? { createdAt: -1 } : { deliveryDate: 1 })
    .select("reference paymentStatus fulfilmentStatus refundStatus customer vendor vendorName recipient.fullName recipient.city deliveryDate totalCents createdAt events.status events.at")
  const orders = await (opts.view === "attention" ? query : query.limit(PAGE_SIZE)).lean()
  const matching = orders
    .map((o) => ({ order: o, attention: attentionReason(o, inactiveVendors, now) }))
    .filter((r) => opts.view !== "attention" || r.attention)
  const rows = matching.slice(0, PAGE_SIZE)

  const [customers, shopName] = await Promise.all([
    User.find({ _id: { $in: rows.map((r) => r.order.customer) } }).select("firstName lastName").lean(),
    vendorNamesFor(rows.map((r) => r.order)),
  ])
  const customerNames = new Map(customers.map((u) => [u._id.toString(), `${u.firstName} ${u.lastName}`]))

  return {
    orders: rows.map(({ order: o, attention }) => ({
      id: o._id.toString(),
      reference: o.reference,
      paymentStatus: o.paymentStatus,
      fulfilmentStatus: o.fulfilmentStatus,
      customerName: customerNames.get(o.customer.toString()) ?? "Unknown customer",
      vendorName: shopName(o),
      recipient: `${o.recipient.fullName}, ${o.recipient.city}`,
      deliveryDate: o.deliveryDate,
      totalCents: o.totalCents,
      attention,
      deadline: currentDeadline(o),
    })),
    truncated: matching.length > PAGE_SIZE || (opts.view !== "attention" && orders.length === PAGE_SIZE),
  }
}

/** The admin order page: the detail, recorded in the audit log as opened by this admin (it shows contact details). */
export async function viewGiftOrder(viewer: AuditActor, id: string, ip?: string, now = new Date()) {
  const detail = await giftOrderDetail(id, now)
  if (detail) await recordView({ actor: viewer, action: "gift.view", target: { kind: "gift", id }, ip })
  return detail
}

/** The admin booking page: the same for a booking, also recorded as opened. */
export async function viewBooking(viewer: AuditActor, id: string, ip?: string) {
  const detail = await bookingDetail(id)
  if (detail) await recordView({ actor: viewer, action: "booking.view", target: { kind: "booking", id }, ip })
  return detail
}

/** Everything support needs on one gift order: people, money movements, and who did what. */
export async function giftOrderDetail(id: string, now = new Date()) {
  if (!isValidObjectId(id)) return null
  const order = await GiftOrder.findById(id).lean<GiftOrderDoc & { createdAt: Date }>()
  if (!order) return null
  const support = await orderSupport("gift", order)
  const inactiveVendors = new Set(support.vendor && support.vendor.status !== "approved" ? [support.vendor._id.toString()] : [])
  return { order, ...support, attention: attentionReason(order, inactiveVendors, now) }
}

/** The same for one booking. */
export async function bookingDetail(id: string) {
  if (!isValidObjectId(id)) return null
  const order = await Booking.findById(id).lean<BookingDoc & { createdAt: Date }>()
  return order && { order, ...(await orderSupport("booking", order)) }
}

type SupportedOrder = Pick<GiftOrderDoc | BookingDoc, "_id" | "customer" | "vendor" | "proofPhotos" | "events">
export type OrderSupport = Awaited<ReturnType<typeof orderSupport>>

/** What surrounds an order of either kind: its people, ledger entries, flagged photos, and events with the names of who acted. */
async function orderSupport(kind: "gift" | "booking", order: SupportedOrder) {
  const actorIds = order.events.flatMap((e) => (e.by ? [e.by] : []))
  const [customer, vendor, transactions, actors, flaggedPhotos] = await Promise.all([
    User.findById(order.customer).select("firstName lastName email phone").lean(),
    Vendor.findById(order.vendor).select("businessName status phone user").lean(),
    Transaction.find({ subjectKind: kind, subjectId: order._id }).sort({ createdAt: 1 }).lean(),
    User.find({ _id: { $in: actorIds } }).select("firstName lastName").lean(),
    // Task 26: proof photos the upload checks flagged for support.
    Media.find({ _id: { $in: order.proofPhotos ?? [] }, "concerns.0": { $exists: true } })
      .select("concerns takenAt similarTo")
      .lean<Array<{ _id: Types.ObjectId; concerns: PhotoConcern[]; takenAt?: Date; similarTo?: { subjectKind: "gift" | "booking"; subjectId: Types.ObjectId } }>>(),
  ])
  const actorNames = new Map(actors.map((u) => [u._id.toString(), `${u.firstName} ${u.lastName}`]))
  return {
    customer,
    vendor,
    transactions,
    flaggedPhotos,
    events: order.events.map((e) => ({ ...e, by: undefined, actor: e.by ? `${e.actor} · ${actorNames.get(e.by.toString()) ?? "deleted user"}` : e.actor })),
  }
}
