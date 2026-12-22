/**
 * The admin metrics page's numbers (DC-014), against a real (in-memory) MongoDB. Orders are
 * written straight to the collection with known dates and histories, so every expected
 * number below can be worked out by hand. Run with `npm run test:integration`.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let metrics: typeof import("./metrics")
let server: MongoMemoryServer

const NOW = new Date("2026-12-16T12:00:00Z")
const daysAgo = (d: number, hours = 0) => new Date(NOW.getTime() - d * 86_400_000 + hours * 3_600_000)
const hoursAfter = (at: Date, h: number) => new Date(at.getTime() + h * 3_600_000)

const ana = new Types.ObjectId()
const ben = new Types.ObjectId()
const cara = new Types.ObjectId()
const flora = new Types.ObjectId()
const pasta = new Types.ObjectId()

let n = 0
function gift(o: { customer: Types.ObjectId; vendor: Types.ObjectId; vendorName: string; at: Date; payment: string; fulfilment?: string; total?: number; fee?: number; acceptedAfter?: number; deliveredAfter?: number; alerted?: "acceptance" | "delivery"; deliveryDate?: string; refund?: string }) {
  const events: { status: string; actor: string; at: Date }[] = [{ status: "awaiting_payment", actor: "customer", at: o.at }]
  if (o.payment !== "awaiting_payment" && o.payment !== "payment_failed") events.push({ status: "paid", actor: "system", at: hoursAfter(o.at, 1) })
  if (o.acceptedAfter !== undefined) events.push({ status: "accepted", actor: "vendor", at: hoursAfter(o.at, 1 + o.acceptedAfter) })
  if (o.deliveredAfter !== undefined) events.push({ status: "delivered", actor: "vendor", at: hoursAfter(o.at, 1 + o.deliveredAfter) })
  return {
    reference: `G-${++n}`,
    customer: o.customer,
    vendor: o.vendor,
    vendorName: o.vendorName,
    currency: "EUR",
    totalCents: o.total ?? 5_000,
    feeCents: o.fee ?? 500,
    subtotalCents: (o.total ?? 5_000) - (o.fee ?? 500),
    paymentStatus: o.payment,
    ...(o.fulfilment && { fulfilmentStatus: o.fulfilment }),
    ...(o.refund && { refundStatus: o.refund }),
    escalations: o.alerted ? [{ deadline: o.alerted, at: hoursAfter(o.at, 12) }] : [],
    // Stored at 12:00 UTC on the day; defaults to two days after the order.
    deliveryDate: o.deliveryDate ? new Date(`${o.deliveryDate}T12:00:00Z`) : new Date(Date.UTC(o.at.getUTCFullYear(), o.at.getUTCMonth(), o.at.getUTCDate() + 2, 12)),
    events,
    createdAt: o.at,
    updatedAt: o.at,
  }
}

before(async () => {
  M = await import("../models")
  metrics = await import("./metrics")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("metrics-tests"))
  // Build the indexes first, so the documents below meet the same unique rules as real ones.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()))

  await M.GiftOrder.collection.insertMany([
    // The last 7 days: 5 placed, 4 paid, 2 delivered, 1 refunded.
    // On time: delivered 16 Dec 09:00 UTC, due 16 Dec 20:00 Prishtina. Support was alerted about a slow acceptance, which doesn't make the delivery late.
    gift({ customer: ana, vendor: flora, vendorName: "Flora", at: daysAgo(1), payment: "paid", fulfilment: "delivered", acceptedAfter: 2, deliveredAfter: 20, deliveryDate: "2026-12-16", alerted: "acceptance" }),
    // Late: delivered 16 Dec 05:00 UTC, due 15 Dec 20:00 Prishtina, though no alert went out. Placed under the shop's old name.
    gift({ customer: ana, vendor: flora, vendorName: "Flora (old name)", at: daysAgo(2), payment: "paid", fulfilment: "delivered", acceptedAfter: 4, deliveredAfter: 40, deliveryDate: "2026-12-15", total: 7_000, fee: 700 }),
    // 23:30 UTC on 13 Dec is already 14 Dec in Prishtina.
    gift({ customer: ben, vendor: pasta, vendorName: "Pasta", at: daysAgo(3, 11.5), payment: "paid", fulfilment: "accepted", acceptedAfter: 6 }),
    gift({ customer: ben, vendor: pasta, vendorName: "Pasta", at: daysAgo(4), payment: "refunded", fulfilment: "rejected", refund: "refund_completed" }),
    gift({ customer: cara, vendor: flora, vendorName: "Flora", at: daysAgo(5), payment: "awaiting_payment" }),
    // The 7 days before: 2 placed, 1 paid.
    gift({ customer: ana, vendor: flora, vendorName: "Flora", at: daysAgo(9), payment: "paid", fulfilment: "delivered", acceptedAfter: 1, deliveredAfter: 10, total: 4_000, fee: 400 }),
    gift({ customer: cara, vendor: flora, vendorName: "Flora", at: daysAgo(10), payment: "payment_failed" }),
    // Older, and an open refund that support still has to clear.
    gift({ customer: cara, vendor: pasta, vendorName: "Pasta", at: daysAgo(60), payment: "paid", fulfilment: "cancelled", refund: "refund_failed" }),
  ])
  const attempt = (status: string, at: Date, subjectKind = "gift") => ({ type: "charge", subjectKind, status, createdAt: at, updatedAt: at, amountCents: 5_000, currency: "EUR", idempotencyKey: new Types.ObjectId().toString() })
  await M.PaymentAttempt.collection.insertMany([
    attempt("succeeded", daysAgo(1)),
    attempt("succeeded", daysAgo(2)),
    attempt("succeeded", daysAgo(3)),
    attempt("failed", daysAgo(3)),
    attempt("unknown", daysAgo(5)),
    attempt("failed", daysAgo(9)),
    // A bill's charge isn't a gift's.
    attempt("failed", daysAgo(2), "bill"),
  ])
  const refund = (amountCents: number, at: Date, subjectKind = "gift") => ({ type: "refund", subjectKind, status: "succeeded", amountCents, currency: "EUR", createdAt: at })
  await M.Transaction.collection.insertMany([refund(5_000, daysAgo(4)), refund(9_999, daysAgo(40)), refund(1_234, daysAgo(2), "bill")])
  const user = (role: string, at: Date) => ({ role, email: `${new Types.ObjectId()}@demo.test`, createdAt: at })
  await M.User.collection.insertMany([user("customer", daysAgo(1)), user("customer", daysAgo(6)), user("vendor", daysAgo(2)), user("customer", daysAgo(8))])
  await M.Vendor.collection.insertMany(["approved", "approved", "pending"].map((status) => ({ status, user: new Types.ObjectId() })))
  await M.OutboxEvent.collection.insertMany(["failed", "done"].map((status) => ({ status, eventId: new Types.ObjectId().toString() })))
  await M.ProviderEvent.collection.insertMany(["dead_letter", "processed"].map((status) => ({ status, provider: "test", eventId: new Types.ObjectId().toString() })))
  // Waiting, answered and done: only the first still needs a reply.
  await M.SupportMessage.collection.insertMany([{ status: "open" }, { status: "open", respondedAt: new Date() }, { status: "done", doneAt: new Date() }].map((m) => ({ ...m, createdAt: new Date() })))
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

describe("business metrics", () => {
  it("counts the period's gift orders and compares with the period before", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.deepEqual(
      [m.gifts.placed, m.gifts.paid, m.gifts.delivered, m.gifts.rejected, m.gifts.refunded, m.gifts.alerted],
      [5, 4, 2, 1, 1, 1],
    )
    assert.equal(m.gifts.paymentConversion, 4 / 5)
  })

  it("on time means delivered by 20:00 Kosovo time on the delivery day, whatever support was alerted about", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.deepEqual([m.gifts.deliveredOnTime, m.gifts.deliveredTimed, m.gifts.onTime], [1, 2, 1 / 2])
  })

  it("compares with the period before", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.equal(m.gifts.change.placed, (5 - 2) / 2)
    assert.equal(m.gifts.change.paid, (4 - 1) / 1)
  })

  it("medians from payment to acceptance and to delivery, from the orders' history", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.equal(m.gifts.hoursToAccept, 4) // 2, 4, 6
    assert.equal(m.gifts.hoursToDeliver, 30) // 20, 40
  })

  it("money: sales of paid orders, fees kept only on those not refunded", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.deepEqual(m.money.gmv, { EUR: 5_000 + 7_000 + 5_000 + 5_000 })
    assert.deepEqual(m.money.fees, { EUR: 500 + 700 + 500 })
    assert.deepEqual(m.money.refunded, { EUR: 5_000 })
    assert.equal(m.money.gmvChange.EUR, (22_000 - 4_000) / 4_000)
  })

  it("payments, customers, shops and the backlog", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.deepEqual(m.payments, { succeeded: 3, failed: 1, unknown: 1, pending: 0, failureRate: 1 / 4 })
    // Cara only has an unpaid order: not a customer who paid.
    assert.deepEqual(m.customers, { signups: 2, signupsChange: (2 - 1) / 1, active: 2, repeat: 2 })
    assert.deepEqual(m.vendors, { approved: 2, pending: 1, suspended: 0 })
    assert.deepEqual(m.backlog, { openRefunds: 1, failedOutbox: 1, providerEvents: 1, unknownPayments: 1, pendingVendors: 1, unansweredMessages: 1 })
  })

  it("top shops by paid orders, under their latest name, with delivery on time among their deliveries", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.deepEqual(
      m.gifts.topVendors.map((v) => [v.id, v.name, v.orders, v.delivered, v.onTime]),
      [
        [flora.toString(), "Flora", 2, 2, 1 / 2],
        [pasta.toString(), "Pasta", 2, 0, null],
      ],
    )
  })

  it("one entry per Kosovo day, quiet days included", async () => {
    const m = await metrics.businessMetrics(7, NOW)
    assert.equal(m.gifts.daily.length, 8) // 9 Dec 13:00 to 16 Dec 13:00, Prishtina time
    assert.equal(m.gifts.daily.reduce((s, d) => s + d.values.placed, 0), 5)
    assert.deepEqual(m.gifts.daily.find((d) => d.day === "2026-12-15")?.values, { placed: 1, paid: 1 })
    assert.deepEqual(m.gifts.daily.find((d) => d.day === "2026-12-16")?.values, { placed: 0, paid: 0 })
    // Both on 14 Dec in Prishtina; in UTC one would fall on 13 Dec.
    assert.deepEqual(m.gifts.daily.find((d) => d.day === "2026-12-14")?.values, { placed: 2, paid: 2 })
    assert.deepEqual(m.gifts.daily.find((d) => d.day === "2026-12-13")?.values, { placed: 0, paid: 0 })
  })

  it("an empty period gives zeros and no rates, not 0%", async () => {
    const m = await metrics.businessMetrics(7, new Date("2020-01-01T00:00:00Z"))
    assert.equal(m.gifts.placed, 0)
    assert.equal(m.gifts.paymentConversion, null)
    assert.equal(m.gifts.onTime, null)
    assert.equal(m.gifts.hoursToAccept, null)
    assert.equal(m.payments.failureRate, null)
    assert.deepEqual(m.money.gmv, {})
  })

  it("reads older records as their backfills would have written them", async () => {
    // A quiet week of its own, long before the orders above.
    const now = new Date("2025-06-10T12:00:00Z")
    const at = new Date("2025-06-08T08:00:00Z")
    const bakery = new Types.ObjectId()
    await M.Vendor.collection.insertOne({ _id: bakery, businessName: "Old Bakery", status: "approved", user: new Types.ObjectId() })
    // Before task 16 (one `status`, "placed" when paid, "out_for_delivery"), task 14 (no shop name) and task 12 (no currency).
    const old = (status: string, events: [string, number][]) => ({
      reference: `OLD-${++n}`,
      customer: ana,
      vendor: bakery,
      totalCents: 3_000,
      feeCents: 300,
      subtotalCents: 2_700,
      status,
      deliveryDate: new Date("2025-06-09T12:00:00Z"),
      events: events.map(([s, h]) => ({ status: s, actor: "system", at: hoursAfter(at, h) })),
      createdAt: at,
      updatedAt: at,
    })
    await M.GiftOrder.collection.insertMany([
      old("delivered", [["placed", 1], ["accepted", 3], ["out_for_delivery", 6], ["delivered", 10]]),
      old("cancelled", [["placed", 1], ["cancelled", 2]]),
      old("awaiting_payment", []),
    ])
    await M.Transaction.collection.insertOne({ type: "refund", subjectKind: "gift", status: "succeeded", amountCents: 3_000, createdAt: at })

    const m = await metrics.businessMetrics(7, now)
    assert.equal(m.gifts.placed, 3)
    assert.equal(m.gifts.paid, 2, "delivered and cancelled were paid; awaiting payment wasn't")
    assert.equal(m.gifts.delivered, 1)
    assert.equal(m.gifts.cancelled, 1)
    assert.equal(m.gifts.refunded, 0, "only the ledger can say an old order was refunded")
    assert.deepEqual(m.money.gmv, { EUR: 6_000 })
    assert.deepEqual(m.money.fees, { EUR: 600 })
    assert.deepEqual(m.money.refunded, { EUR: 3_000 })
    assert.equal(m.gifts.hoursToAccept, 2, "from 'placed', where payment went through")
    assert.equal(m.gifts.hoursToDeliver, 9)
    assert.equal(m.gifts.onTime, 1, "delivered 8 Jun 18:00 UTC, due 9 Jun 20:00 Prishtina")
    assert.deepEqual(m.gifts.topVendors.map((v) => [v.name, v.orders]), [["Old Bakery", 2]])
  })
})
