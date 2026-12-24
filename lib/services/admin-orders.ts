import "server-only"
import { subHours } from "date-fns"
import { isValidObjectId, type Types } from "mongoose"
import {
  ACCEPT_BY_LOCAL_HOUR,
  ACCEPT_WITHIN_HOURS,
  DELIVER_BY_LOCAL_HOUR,
  DISPATCH_BY_LOCAL_HOUR,
  lastDeliveryDayPastCutoff,
} from "../domain/deadlines"
import { attentionReason, ORDER_QUEUES, QUEUE_OF, responsibility, type AttentionReason, type InactiveShop, type OrderQueue } from "../domain/order-queues"
import type { PhotoConcern } from "../domain/photo-checks"
import { reconciliationKey } from "../domain/reconciliation"
import { Booking, GiftOrder, Media, ProblemResolution, Transaction, User, Vendor, type BookingDoc, type GiftOrderDoc } from "../models"
import { peopleById } from "./admins"
import { recordView, type AuditActor } from "./audit"
import { vendorNamesFor } from "../order-names"
import { OPEN_GIFT, UNSETTLED_GIFT } from "../queries"

/** "attention" is every order in a queue; each queue is one kind of it (lib/domain/order-queues.ts). */
export const GIFT_ORDER_VIEWS = ["attention", ...ORDER_QUEUES, "mine", "open", "all"] as const
export type GiftOrderView = (typeof GIFT_ORDER_VIEWS)[number]

const PAGE_SIZE = 100

/** Whether a view lists orders that need support, all of them or one queue. */
const isAttentionView = (view: GiftOrderView): view is "attention" | OrderQueue => view === "attention" || (ORDER_QUEUES as readonly string[]).includes(view)

/**
 * Cancelled or rejected, yet the money still counts as paid: the refund is still being
 * tried, or it failed (lib/services/refunds.ts). Also catches refunds from before they
 * were tracked, which have no refund status.
 */
const REFUND_PENDING = { fulfilmentStatus: { $in: ["rejected", "cancelled"] }, paymentStatus: "paid" }
/** Paid, but its delivery never started, so the shop can't see it. `null` matches a missing field. */
const NOT_SENT = { paymentStatus: "paid", fulfilmentStatus: null }

/** Shops that can't act on their orders, and since when. */
async function inactiveShops() {
  const vendors = await Vendor.find({ status: { $ne: "approved" } }).select("statusChangedAt").lean()
  return new Map(vendors.map((v): [string, InactiveShop] => [v._id.toString(), { since: v.statusChangedAt }]))
}

/**
 * A database filter for orders that may need attention, so the queue doesn't load
 * every open order. It may over-include ("12h after payment" is measured from
 * creation, which is never after payment), never under-include; `attentionReason`
 * makes the exact call.
 */
function attentionCandidates(inactiveVendorIds: string[], now: Date): { $or: Record<string, unknown>[] } {
  return {
    $or: [
      { ...OPEN_GIFT, vendor: { $in: inactiveVendorIds } },
      { fulfilmentStatus: "exception" },
      REFUND_PENDING,
      NOT_SENT,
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

const LISTED = "reference paymentStatus fulfilmentStatus refundStatus customer vendor vendorName recipient.fullName recipient.city deliveryDate totalCents createdAt events.status events.at assignedTo"
type ListedOrder = GiftOrderDoc & { createdAt: Date }

/** Loads the orders matching `filter` that need support at `now`, each with the reason. Bounded by unfinished orders. */
async function needingAttention(filter: Record<string, unknown>, shops: Map<string, InactiveShop>, now: Date) {
  const candidates = await GiftOrder.find({ ...filter, ...attentionCandidates([...shops.keys()], now) }).select(LISTED).lean<ListedOrder[]>()
  // Support can settle a "never sent" order another way and mark it handled on the Problems page; it's no longer waiting then.
  const handled = await handledUnsent(candidates)
  return candidates.flatMap((order) => {
    const reason = handled.has(order._id.toString()) ? null : attentionReason(order, shops.get(order.vendor.toString()), now)
    return reason ? [{ order, reason }] : []
  })
}

/** Ids of the paid orders that never reached their shop which support already marked handled. */
async function handledUnsent(orders: Array<Pick<GiftOrderDoc, "_id" | "fulfilmentStatus">>) {
  const byKey = new Map(orders.filter((o) => !o.fulfilmentStatus).map((o) => [reconciliationKey({ problem: "paid_not_fulfilling", kind: "gift", id: o._id.toString() }), o._id.toString()]))
  if (byKey.size === 0) return new Set<string>()
  const resolved = await ProblemResolution.find({ key: { $in: [...byKey.keys()] } }).select("key").lean()
  return new Set(resolved.map((r) => byKey.get(r.key)!))
}

/** How many orders each queue holds, and how many of the viewer's own aren't finished. */
export async function giftQueueCounts(adminId: string, now = new Date()) {
  const [waiting, mine] = await Promise.all([inactiveShops().then((shops) => needingAttention({}, shops, now)), GiftOrder.countDocuments({ assignedTo: adminId, ...UNSETTLED_GIFT })])
  const counts: Record<"attention" | OrderQueue | "mine", number> = { attention: waiting.length, unaccepted: 0, overdue: 0, reported: 0, failed: 0, mine }
  for (const { reason } of waiting) counts[QUEUE_OF[reason]]++
  return counts
}

export async function findGiftOrders(opts: { view: GiftOrderView; q?: string; viewerId?: string; now?: Date }) {
  const now = opts.now ?? new Date()
  const { view } = opts
  const shops = await inactiveShops()
  const search = await searchFilter(opts.q)

  let matching: Array<{ order: ListedOrder; reason: AttentionReason | null }>
  if (isAttentionView(view)) {
    // Filtered in full and only then paged, so a false candidate can't push a flagged order off the page.
    matching = (await needingAttention(search, shops, now)).filter((r) => view === "attention" || QUEUE_OF[r.reason] === view)
  } else {
    const filter = { ...search, ...(view === "open" && OPEN_GIFT), ...(view === "mine" && { assignedTo: opts.viewerId ?? null, ...UNSETTLED_GIFT }) }
    // One more than a page, to know whether there are more.
    const orders = await GiftOrder.find(filter).sort(view === "all" ? { createdAt: -1 } : { deliveryDate: 1 }).limit(PAGE_SIZE + 1).select(LISTED).lean<ListedOrder[]>()
    const handled = await handledUnsent(orders)
    matching = orders.map((order) => ({ order, reason: handled.has(order._id.toString()) ? null : attentionReason(order, shops.get(order.vendor.toString()), now) }))
  }

  const person = await peopleById(matching.map((r) => r.order.assignedTo))
  const all = matching.map(({ order, reason }) => {
    const owner = person(order.assignedTo)
    const turn = reason || order.fulfilmentStatus ? responsibility(order, { inactiveShop: shops.get(order.vendor.toString()), taken: owner?.active ?? false, now }) : null
    return { order, reason, owner, turn }
  })
  // Queues are worked through by what's due first.
  if (isAttentionView(view)) all.sort((a, b) => (a.turn?.by.getTime() ?? 0) - (b.turn?.by.getTime() ?? 0))
  const rows = all.slice(0, PAGE_SIZE)

  const [customers, shopName] = await Promise.all([
    User.find({ _id: { $in: rows.map((r) => r.order.customer) } }).select("firstName lastName").lean(),
    vendorNamesFor(rows.map((r) => r.order)),
  ])
  const customerNames = new Map(customers.map((u) => [u._id.toString(), `${u.firstName} ${u.lastName}`]))

  return {
    orders: rows.map(({ order: o, reason, owner, turn }) => ({
      id: o._id.toString(),
      reference: o.reference,
      paymentStatus: o.paymentStatus,
      fulfilmentStatus: o.fulfilmentStatus,
      customerName: customerNames.get(o.customer.toString()) ?? "Unknown customer",
      vendorName: shopName(o),
      recipient: `${o.recipient.fullName}, ${o.recipient.city}`,
      deliveryDate: o.deliveryDate,
      totalCents: o.totalCents,
      attention: reason,
      owner,
      turn,
    })),
    truncated: all.length > PAGE_SIZE,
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
  const [support, person, handled] = await Promise.all([orderSupport("gift", order), peopleById([order.assignedTo]), handledUnsent([order])])
  const inactiveShop: InactiveShop | undefined = support.vendor && support.vendor.status !== "approved" ? { since: support.vendor.statusChangedAt } : undefined
  const owner = person(order.assignedTo)
  const settled = handled.size > 0
  return {
    order,
    ...support,
    owner,
    attention: settled ? null : attentionReason(order, inactiveShop, now),
    turn: settled ? null : responsibility(order, { inactiveShop, taken: owner?.active ?? false, now }),
  }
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
    Vendor.findById(order.vendor).select("businessName status statusChangedAt phone user").lean(),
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
