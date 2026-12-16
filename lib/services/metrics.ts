import "server-only"
import { KOSOVO_TIME_ZONE } from "../domain/deadlines"
import { change, fillDays, median, periods, rate } from "../domain/metrics"
import type { RefundStatus } from "../domain/workflow"
import { Bill, Booking, GiftOrder, OutboxEvent, PaymentAttempt, ProviderEvent, Transaction, User, Vendor } from "../models"

/**
 * Business metrics for the admin metrics page (DC-014), straight from the database: how the
 * gift pilot is doing (orders, conversion, delivery on time, money), payments, customers,
 * shops, and the backlog support has to clear. One aggregation per collection and period;
 * volumes are a pilot's, so medians are worked out from the period's orders in memory.
 */

type Period = { from: Date; to: Date }
type ByCurrency = Record<string, number>

const PAID = ["paid", "refunded"]
const count = (cond: unknown) => ({ $sum: { $cond: [cond, 1, 0] } })
const missedDeadline = { $gt: [{ $size: { $ifNull: ["$escalations", []] } }, 0] }
/** When the order first reached `status`, from its event history. */
const firstAt = (status: string) => ({ $min: { $map: { input: { $filter: { input: { $ifNull: ["$events", []] }, cond: { $eq: ["$$this.status", status] } } }, in: "$$this.at" } } })

type GiftCounts = { placed: number; paid: number; delivered: number; rejected: number; cancelled: number; refunded: number; missedDeadline: number; deliveredLate: number }
type GiftFacet = {
  counts: GiftCounts[]
  money: { _id: string; gmv: number; fees: number }[]
  daily: { _id: string; placed: number; paid: number }[]
  timings: { paidAt?: Date; acceptedAt?: Date; deliveredAt?: Date }[]
  vendors: { _id: unknown; name?: string; orders: number; delivered: number; late: number }[]
  customers: { active: number; repeat: number }[]
}

const ZERO_COUNTS: GiftCounts = { placed: 0, paid: 0, delivered: 0, rejected: 0, cancelled: 0, refunded: 0, missedDeadline: 0, deliveredLate: 0 }

async function giftFacets({ from, to }: Period): Promise<GiftFacet> {
  const isPaid = { $in: ["$paymentStatus", PAID] }
  const delivered = { $eq: ["$fulfilmentStatus", "delivered"] }
  const [row] = await GiftOrder.aggregate<GiftFacet>([
    { $match: { createdAt: { $gte: from, $lt: to } } },
    {
      $facet: {
        counts: [
          {
            $group: {
              _id: null,
              placed: { $sum: 1 },
              paid: count(isPaid),
              delivered: count(delivered),
              rejected: count({ $eq: ["$fulfilmentStatus", "rejected"] }),
              cancelled: count({ $eq: ["$fulfilmentStatus", "cancelled"] }),
              refunded: count({ $eq: ["$paymentStatus", "refunded"] }),
              missedDeadline: count(missedDeadline),
              deliveredLate: count({ $and: [delivered, missedDeadline] }),
            },
          },
          { $project: { _id: 0 } },
        ],
        // Money taken for orders that were paid; the platform keeps the fee unless the order was refunded.
        money: [
          { $match: { paymentStatus: { $in: PAID } } },
          { $group: { _id: "$currency", gmv: { $sum: "$totalCents" }, fees: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$feeCents", 0] } } } },
        ],
        daily: [
          { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: KOSOVO_TIME_ZONE } }, placed: { $sum: 1 }, paid: count(isPaid) } },
          { $sort: { _id: 1 } },
        ],
        timings: [{ $match: { paymentStatus: { $in: PAID } } }, { $project: { _id: 0, paidAt: firstAt("paid"), acceptedAt: firstAt("accepted"), deliveredAt: firstAt("delivered") } }],
        vendors: [
          { $match: { paymentStatus: { $in: PAID } } },
          { $group: { _id: "$vendor", name: { $last: "$vendorName" }, orders: { $sum: 1 }, delivered: count(delivered), late: count(missedDeadline) } },
          { $sort: { orders: -1, _id: 1 } },
          { $limit: 5 },
        ],
        customers: [
          { $group: { _id: "$customer", orders: { $sum: 1 } } },
          { $group: { _id: null, active: { $sum: 1 }, repeat: count({ $gte: ["$orders", 2] }) } },
          { $project: { _id: 0 } },
        ],
      },
    },
  ])
  return row
}

const hoursBetween = (a?: Date, b?: Date) => (a && b ? (b.getTime() - a.getTime()) / 3_600_000 : NaN)

function byCurrency(rows: { _id: string; [k: string]: unknown }[], field: string): ByCurrency {
  return Object.fromEntries(rows.map((r) => [r._id, r[field] as number]))
}

async function paymentCounts({ from, to }: Period) {
  const rows = await PaymentAttempt.aggregate<{ _id: string; n: number }>([
    { $match: { type: "charge", createdAt: { $gte: from, $lt: to } } },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ])
  const n = (status: string) => rows.find((r) => r._id === status)?.n ?? 0
  return { succeeded: n("succeeded"), failed: n("failed"), unknown: n("unknown"), pending: n("pending") }
}

async function refundedMoney({ from, to }: Period): Promise<ByCurrency> {
  const rows = await Transaction.aggregate<{ _id: string; total: number }>([
    { $match: { type: "refund", status: "succeeded", createdAt: { $gte: from, $lt: to } } },
    { $group: { _id: "$currency", total: { $sum: "$amountCents" } } },
  ])
  return byCurrency(rows, "total")
}

/** What support has to clear now, whatever the period. */
async function backlog() {
  const openRefund = { refundStatus: { $in: ["refund_pending", "refund_failed"] satisfies RefundStatus[] } }
  const [giftRefunds, billRefunds, bookingRefunds, failedOutbox, providerEvents, unknownPayments, pendingVendors] = await Promise.all([
    GiftOrder.countDocuments(openRefund),
    Bill.countDocuments(openRefund),
    Booking.countDocuments(openRefund),
    OutboxEvent.countDocuments({ status: "failed" }),
    ProviderEvent.countDocuments({ status: { $in: ["dead_letter", "needs_review"] } }),
    PaymentAttempt.countDocuments({ status: "unknown" }),
    Vendor.countDocuments({ status: "pending" }),
  ])
  return { openRefunds: giftRefunds + billRefunds + bookingRefunds, failedOutbox, providerEvents, unknownPayments, pendingVendors }
}

export async function businessMetrics(days: number, now = new Date()) {
  const { current, previous } = periods(days, now)
  const [gifts, before, payments, refunded, signups, signupsBefore, vendorRows, queue] = await Promise.all([
    giftFacets(current),
    giftFacets(previous),
    paymentCounts(current),
    refundedMoney(current),
    User.countDocuments({ role: "customer", createdAt: { $gte: current.from, $lt: current.to } }),
    User.countDocuments({ role: "customer", createdAt: { $gte: previous.from, $lt: previous.to } }),
    Vendor.aggregate<{ _id: string; n: number }>([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    backlog(),
  ])
  const counts = gifts.counts[0] ?? ZERO_COUNTS
  const countsBefore = before.counts[0] ?? ZERO_COUNTS
  const gmv = byCurrency(gifts.money, "gmv")
  const gmvBefore = byCurrency(before.money, "gmv")
  const customers = gifts.customers[0] ?? { active: 0, repeat: 0 }
  const vendorStatus = (s: string) => vendorRows.find((r) => r._id === s)?.n ?? 0

  return {
    days,
    period: current,
    gifts: {
      ...counts,
      change: { placed: change(counts.placed, countsBefore.placed), paid: change(counts.paid, countsBefore.paid) },
      /** Of orders placed, how many were paid for. */
      paymentConversion: rate(counts.paid, counts.placed),
      /** Of orders delivered, how many without missing a deadline. */
      onTime: rate(counts.delivered - counts.deliveredLate, counts.delivered),
      hoursToAccept: median(gifts.timings.map((t) => hoursBetween(t.paidAt, t.acceptedAt))),
      hoursToDeliver: median(gifts.timings.map((t) => hoursBetween(t.paidAt, t.deliveredAt))),
      daily: fillDays(current.from, current.to, KOSOVO_TIME_ZONE, new Map(gifts.daily.map((d) => [d._id, { placed: d.placed, paid: d.paid }])), { placed: 0, paid: 0 }),
      topVendors: gifts.vendors.map((v) => ({ id: String(v._id), name: v.name ?? "Unnamed shop", orders: v.orders, delivered: v.delivered, onTime: rate(v.orders - v.late, v.orders) })),
    },
    money: {
      gmv,
      gmvChange: Object.fromEntries(Object.entries(gmv).map(([cur, v]) => [cur, change(v, gmvBefore[cur] ?? 0)])),
      fees: byCurrency(gifts.money, "fees"),
      refunded,
    },
    payments: { ...payments, failureRate: rate(payments.failed, payments.succeeded + payments.failed) },
    customers: { signups, signupsChange: change(signups, signupsBefore), active: customers.active, repeat: customers.repeat },
    vendors: { approved: vendorStatus("approved"), pending: vendorStatus("pending"), suspended: vendorStatus("suspended") },
    backlog: queue,
  }
}

export type BusinessMetrics = Awaited<ReturnType<typeof businessMetrics>>
