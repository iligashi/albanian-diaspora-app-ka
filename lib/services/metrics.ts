import "server-only"
import { KOSOVO_TIME_ZONE } from "../domain/deadlines"
import { change, fillDays, periods, rate, summarisePaidOrders, type PaidOrderFacts } from "../domain/metrics"
import type { RefundStatus } from "../domain/workflow"
import { Bill, Booking, GiftOrder, OutboxEvent, PaymentAttempt, ProviderEvent, Transaction, User, Vendor } from "../models"

/**
 * Business metrics for the admin metrics page (DC-014), straight from the database: how the
 * gift pilot is doing (orders, conversion, delivery on time, money), payments, customers,
 * shops, and the backlog support has to clear. One aggregation per collection and period.
 * Gift orders count in the period they were placed in. Volumes are a pilot's, so what needs
 * each paid order (delivery on time, medians, shops, repeat customers) is worked out in
 * memory from one small row per order (lib/domain/metrics.ts).
 */

type Period = { from: Date; to: Date }
type ByCurrency = Record<string, number>

const PAID = ["paid", "refunded"]
const count = (cond: unknown) => ({ $sum: { $cond: [cond, 1, 0] } })
const alerted = { $gt: [{ $size: { $ifNull: ["$escalations", []] } }, 0] }
/** When the order first reached `status`, from its event history. */
const firstAt = (status: string) => ({ $min: { $map: { input: { $filter: { input: { $ifNull: ["$events", []] }, cond: { $eq: ["$$this.status", status] } } }, in: "$$this.at" } } })

type GiftCounts = { placed: number; paid: number; delivered: number; rejected: number; cancelled: number; refunded: number; alerted: number }
type PaidOrderRow = Omit<PaidOrderFacts, "customer" | "vendor"> & { customer: unknown; vendor: unknown }
type GiftFacet = {
  counts: GiftCounts[]
  money: { _id: string; gmv: number; fees: number }[]
  daily: { _id: string; placed: number; paid: number }[]
  paidOrders: PaidOrderRow[]
}

const ZERO_COUNTS: GiftCounts = { placed: 0, paid: 0, delivered: 0, rejected: 0, cancelled: 0, refunded: 0, alerted: 0 }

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
              // Support was alerted about a missed deadline (lib/services/escalations.ts).
              alerted: count(alerted),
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
        // Oldest first, so a shop's latest name wins.
        paidOrders: [
          { $match: { paymentStatus: { $in: PAID } } },
          { $sort: { createdAt: 1, _id: 1 } },
          {
            $project: {
              _id: 0,
              customer: 1,
              vendor: 1,
              vendorName: 1,
              deliveryDate: 1,
              delivered,
              paidAt: firstAt("paid"),
              acceptedAt: firstAt("accepted"),
              deliveredAt: firstAt("delivered"),
            },
          },
        ],
      },
    },
  ])
  return row
}

function byCurrency(rows: { _id: string; [k: string]: unknown }[], field: string): ByCurrency {
  return Object.fromEntries(rows.map((r) => [r._id, r[field] as number]))
}

async function paymentCounts({ from, to }: Period) {
  const rows = await PaymentAttempt.aggregate<{ _id: string; n: number }>([
    { $match: { type: "charge", subjectKind: "gift", createdAt: { $gte: from, $lt: to } } },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ])
  const n = (status: string) => rows.find((r) => r._id === status)?.n ?? 0
  return { succeeded: n("succeeded"), failed: n("failed"), unknown: n("unknown"), pending: n("pending") }
}

async function refundedMoney({ from, to }: Period): Promise<ByCurrency> {
  const rows = await Transaction.aggregate<{ _id: string; total: number }>([
    { $match: { type: "refund", subjectKind: "gift", status: "succeeded", createdAt: { $gte: from, $lt: to } } },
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
  const paid = summarisePaidOrders(gifts.paidOrders.map((o) => ({ ...o, customer: String(o.customer), vendor: String(o.vendor) })))
  const vendorStatus = (s: string) => vendorRows.find((r) => r._id === s)?.n ?? 0

  return {
    days,
    period: current,
    gifts: {
      ...counts,
      change: { placed: change(counts.placed, countsBefore.placed), paid: change(counts.paid, countsBefore.paid) },
      /** Of orders placed, how many were paid for. */
      paymentConversion: rate(counts.paid, counts.placed),
      /** Of orders delivered (with a known delivery time), how many by 20:00 Kosovo time on the delivery day. */
      onTime: paid.onTime,
      deliveredTimed: paid.deliveredTimed,
      deliveredOnTime: paid.deliveredOnTime,
      hoursToAccept: paid.hoursToAccept,
      hoursToDeliver: paid.hoursToDeliver,
      daily: fillDays(current.from, current.to, KOSOVO_TIME_ZONE, new Map(gifts.daily.map((d) => [d._id, { placed: d.placed, paid: d.paid }])), { placed: 0, paid: 0 }),
      topVendors: paid.topShops,
    },
    money: {
      gmv,
      gmvChange: Object.fromEntries(Object.entries(gmv).map(([cur, v]) => [cur, change(v, gmvBefore[cur] ?? 0)])),
      fees: byCurrency(gifts.money, "fees"),
      refunded,
    },
    payments: { ...payments, failureRate: rate(payments.failed, payments.succeeded + payments.failed) },
    customers: { signups, signupsChange: change(signups, signupsBefore), active: paid.customers.active, repeat: paid.customers.repeat },
    vendors: { approved: vendorStatus("approved"), pending: vendorStatus("pending"), suspended: vendorStatus("suspended") },
    backlog: queue,
  }
}

export type BusinessMetrics = Awaited<ReturnType<typeof businessMetrics>>
