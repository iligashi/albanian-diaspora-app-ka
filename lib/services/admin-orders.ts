import "server-only"
import { startOfDay, subHours } from "date-fns"
import { isValidObjectId, type Types } from "mongoose"
import { ACCEPT_WITHIN_HOURS, acceptanceDeadline, lastDeliveryDayPastMorningCutoff, paidAt } from "../domain/deadlines"
import { GiftOrder, Transaction, User, Vendor, type GiftOrderDoc } from "../models"
import { OPEN_GIFT } from "../queries"

export const GIFT_ORDER_VIEWS = ["attention", "open", "all"] as const
export type GiftOrderView = (typeof GIFT_ORDER_VIEWS)[number]

const PAGE_SIZE = 100

export type AttentionReason = "overdue" | "not_accepted" | "shop_suspended"

type AttentionInput = {
  status: string
  deliveryDate: Date
  createdAt: Date
  vendor: Types.ObjectId
  events?: Array<{ status: string; at?: Date | null }>
}

/**
 * Why an open order needs support, or null when it's on track. Checked in order of
 * urgency: a suspended shop can't act at all, a missed date has already failed the
 * family, a missed acceptance deadline (launch scope) is a warning.
 */
export function attentionReason(order: AttentionInput, inactiveVendors: Set<string>, now: Date): AttentionReason | null {
  if (!(OPEN_GIFT as readonly string[]).includes(order.status)) return null
  if (inactiveVendors.has(order.vendor.toString())) return "shop_suspended"
  if (order.deliveryDate < startOfDay(now)) return "overdue"
  if (order.status === "placed" && acceptanceDeadline({ paidAt: paidAt(order), deliveryDate: order.deliveryDate }) <= now) return "not_accepted"
  return null
}

/**
 * Turns the support search box into a filter: an email finds that customer's orders,
 * anything else is a reference prefix (GF-…). Input is reduced to safe characters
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
  return { reference: { $regex: `^${reference}` } }
}

export async function findGiftOrders(opts: { view: GiftOrderView; q?: string; now?: Date }) {
  const now = opts.now ?? new Date()
  const inactive = await Vendor.find({ status: { $ne: "approved" } }).select("_id").lean()
  const inactiveVendors = new Set(inactive.map((v) => v._id.toString()))

  const filter: Record<string, unknown> = await searchFilter(opts.q)
  if (opts.view === "open") filter.status = { $in: OPEN_GIFT }
  if (opts.view === "attention") {
    filter.status = { $in: OPEN_GIFT }
    // Candidates for attentionReason. The morning cut-off is exact; "12h after payment"
    // uses createdAt, which is never after payment, so it can only over-include (e.g. a
    // retried payment). The exact rule is applied below, *before* the page limit, so
    // false candidates can never push a flagged order off the page.
    filter.$or = [
      { vendor: { $in: inactive.map((v) => v._id) } },
      { deliveryDate: { $lt: startOfDay(now) } },
      { status: "placed", createdAt: { $lt: subHours(now, ACCEPT_WITHIN_HOURS) } },
      { status: "placed", deliveryDate: { $lte: lastDeliveryDayPastMorningCutoff(now) } },
    ]
  }

  // The attention view is bounded by open orders, so it is filtered in full and then
  // paged; the other views page in the database.
  const query = GiftOrder.find(filter)
    .sort(opts.view === "all" ? { createdAt: -1 } : { deliveryDate: 1 })
    .select("reference status customer vendor recipient.fullName recipient.city deliveryDate totalCents createdAt events.status events.at")
  const orders = await (opts.view === "attention" ? query : query.limit(PAGE_SIZE)).lean()
  const matching = orders
    .map((o) => ({ order: o, attention: attentionReason(o, inactiveVendors, now) }))
    .filter((r) => opts.view !== "attention" || r.attention)
  const rows = matching.slice(0, PAGE_SIZE)

  const [customers, vendors] = await Promise.all([
    User.find({ _id: { $in: rows.map((r) => r.order.customer) } }).select("firstName lastName").lean(),
    Vendor.find({ _id: { $in: rows.map((r) => r.order.vendor) } }).select("businessName").lean(),
  ])
  const customerNames = new Map(customers.map((u) => [u._id.toString(), `${u.firstName} ${u.lastName}`]))
  const vendorNames = new Map(vendors.map((v) => [v._id.toString(), v.businessName]))

  return {
    orders: rows.map(({ order: o, attention }) => ({
      id: o._id.toString(),
      reference: o.reference,
      status: o.status,
      customerName: customerNames.get(o.customer.toString()) ?? "Unknown customer",
      vendorName: vendorNames.get(o.vendor.toString()) ?? "Unknown shop",
      recipient: `${o.recipient.fullName}, ${o.recipient.city}`,
      deliveryDate: o.deliveryDate,
      totalCents: o.totalCents,
      attention,
      acceptBy: o.status === "placed" ? acceptanceDeadline({ paidAt: paidAt(o), deliveryDate: o.deliveryDate }) : null,
    })),
    truncated: matching.length > PAGE_SIZE || (opts.view !== "attention" && orders.length === PAGE_SIZE),
  }
}

/** Everything support needs on one order: people, money movements, and who did what. */
export async function giftOrderDetail(id: string, now = new Date()) {
  if (!isValidObjectId(id)) return null
  const order = await GiftOrder.findById(id).lean<GiftOrderDoc & { createdAt: Date }>()
  if (!order) return null

  const actorIds = order.events.flatMap((e) => (e.by ? [e.by] : []))
  const [customer, vendor, transactions, actors] = await Promise.all([
    User.findById(order.customer).select("firstName lastName email phone").lean(),
    Vendor.findById(order.vendor).select("businessName status phone user").lean(),
    Transaction.find({ subjectKind: "gift", subjectId: order._id }).sort({ createdAt: 1 }).lean(),
    User.find({ _id: { $in: actorIds } }).select("firstName lastName").lean(),
  ])
  const actorNames = new Map(actors.map((u) => [u._id.toString(), `${u.firstName} ${u.lastName}`]))
  const inactiveVendors = new Set(vendor && vendor.status !== "approved" ? [vendor._id.toString()] : [])

  return {
    order,
    customer,
    vendor,
    transactions,
    attention: attentionReason(order, inactiveVendors, now),
    events: order.events.map((e) => ({ ...e, by: undefined, actor: e.by ? `${e.actor} · ${actorNames.get(e.by.toString()) ?? "deleted user"}` : e.actor })),
  }
}
