/**
 * Cancelling and refunding while the payment is being confirmed, against a real
 * (in-memory) MongoDB (roadmap DC-01). Whatever order the two arrive in, an order ends
 * either paid and going ahead, or ended with its charge refunded exactly once; a
 * confirmation that comes late or twice never reopens it.
 * Run with `npm run test:integration`.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import mongoose, { type Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { gate, stallFirstQuery } from "./test-gates"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"
// Made per run: a literal would look like a leaked key to the secret scan.
process.env.TEST_WEBHOOK_SECRET ??= randomBytes(32).toString("hex")

type Provider = import("../payments").PaymentProvider
type Kind = "gift" | "booking" | "bill"

let M: typeof import("../models")
let orders: typeof import("./orders")
let adminService: typeof import("./admin")
let outbox: typeof import("./outbox")
let records: typeof import("./payment-records")
let holds: typeof import("./booking-holds")
let core: typeof import("./core")
let card: Provider
let realCharge: Provider["charge"]
let server: MongoMemoryServer
let customer: { id: string; role: "customer" }
let adminId: string
let recipientId: string
let productId: string
let offeringId: string

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  adminService = await import("./admin")
  outbox = await import("./outbox")
  records = await import("./payment-records")
  holds = await import("./booking-holds")
  core = await import("./core")
  card = (await import("../payments")).paymentProvider()
  realCharge = card.charge
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("payment-race-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  customer = { id: arben._id.toString(), role: "customer" }
  adminId = (await M.User.findOne({ role: "admin" }).lean())!._id.toString()
  recipientId = (await M.Recipient.findOne({ owner: arben._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  productId = (await M.Product.findOne({ vendor: flora._id, active: true }).lean())!._id.toString()
  const providers = await M.Vendor.find({ kind: "services", status: "approved", serviceCities: "Prishtinë" }).lean()
  offeringId = (await M.Offering.findOne({ active: true, vendor: { $in: providers.map((v) => v._id) } }).lean())!._id.toString()
})

// One customer places every order here, more than an hour allows.
beforeEach(async () => {
  await M.RateLimit.deleteMany({})
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

afterEach(() => {
  card.charge = realCharge
})

const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000)
let day = 20
/** A day no other booking here uses, so slots never clash. */
const nextDay = () => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + day++)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

type AnyOrder = { _id: Types.ObjectId; reference: string; status?: string; paymentStatus?: string; fulfilmentStatus?: string; refundStatus?: string; events: { status: string }[] }

/** How each kind of order is placed, confirmed and cancelled, and what it looks like in each end state. */
const KINDS = {
  gift: {
    place: () => orders.placeGiftOrder(customer.id, { productId, quantity: 1, recipientId, deliveryDate: nextDay(), message: undefined }),
    latest: () => M.GiftOrder.findOne({ customer: customer.id }).sort({ _id: -1 }).lean(),
    load: (id) => M.GiftOrder.findById(id).lean(),
    settle: (doc, ok) => orders.settleGiftPayment(doc as never, ok ? { ok } : { ok, reason: "Declined" }),
    cancel: (id) => orders.updateGiftOrder(customer, id.toString(), "cancelled"),
    model: () => M.GiftOrder,
    paidEvent: "paid",
    waiting: (o) => o.paymentStatus === "awaiting_payment",
    goingAhead: (o) => o.paymentStatus === "paid" && o.fulfilmentStatus === "pending_acceptance",
    ended: (o) => o.paymentStatus === "refunded" && o.fulfilmentStatus === "cancelled",
  },
  booking: {
    place: () => orders.requestBooking(customer.id, { offeringId, recipientId, date: nextDay(), timeSlot: "16:00–18:00", notes: undefined }),
    latest: () => M.Booking.findOne({ customer: customer.id }).sort({ _id: -1 }).lean(),
    load: (id) => M.Booking.findById(id).lean(),
    settle: (doc, ok) => orders.settleBookingPayment(doc as never, ok ? { ok } : { ok, reason: "Declined" }),
    cancel: (id) => orders.updateBooking(customer, id.toString(), "cancelled"),
    model: () => M.Booking,
    paidEvent: "requested",
    waiting: (o) => o.status === "awaiting_payment",
    goingAhead: (o) => o.status === "requested",
    ended: (o) => o.status === "cancelled",
  },
  bill: {
    place: () => orders.payBill(customer.id, { recipientId, provider: "kesco", accountNumber: "DP-12345678", period: "2026-11", amount: 4000 as never }),
    latest: () => M.Bill.findOne({ customer: customer.id }).sort({ _id: -1 }).lean(),
    load: (id) => M.Bill.findById(id).lean(),
    settle: (doc, ok) => orders.settleBillPayment(doc as never, ok ? { ok } : { ok, reason: "Declined" }),
    // Customers can't cancel a bill; support refunds it.
    cancel: (id) => adminService.refundBill(id.toString(), "Paid it another way", adminId),
    model: () => M.Bill,
    paidEvent: "paid",
    waiting: (o) => o.status === "awaiting_payment",
    goingAhead: (o) => o.status === "paid",
    ended: (o) => o.status === "refunded",
  },
} satisfies Record<
  Kind,
  {
    place: () => Promise<unknown>
    latest: () => PromiseLike<unknown>
    load: (id: Types.ObjectId) => PromiseLike<unknown>
    settle: (doc: AnyOrder, ok: boolean) => Promise<unknown>
    cancel: (id: Types.ObjectId) => Promise<unknown>
    model: () => object
    paidEvent: string
    waiting: (o: AnyOrder) => boolean
    goingAhead: (o: AnyOrder) => boolean
    ended: (o: AnyOrder) => boolean
  }
>

const load = async (kind: Kind, id: Types.ObjectId) => (await KINDS[kind].load(id)) as unknown as AnyOrder
const count = (id: Types.ObjectId, type: "charge" | "refund") => M.Transaction.countDocuments({ subjectId: id, type, status: "succeeded" })

/** An order whose checkout stopped before the charge answered: nobody knows yet whether it's paid. */
async function placedWithoutAnswer(kind: Kind): Promise<AnyOrder> {
  card.charge = async () => {
    throw new Error("timeout")
  }
  await assert.rejects(KINDS[kind].place())
  card.charge = realCharge
  const order = (await KINDS[kind].latest()) as unknown as AnyOrder
  assert.ok(KINDS[kind].waiting(order))
  return order
}

/** The provider's answer to the order's charge arrives. */
async function confirmCharge(id: Types.ObjectId) {
  const attempt = (await M.PaymentAttempt.findOne({ subjectId: id, type: "charge" }).lean())!
  await core.completeAttempt(attempt, { ok: true, providerReference: `test_ch_${randomUUID().slice(0, 12)}` })
}

/** Exactly one of the two honest endings, with the ledger to match. */
async function assertConsistent(kind: Kind, id: Types.ObjectId, label: string) {
  const order = await load(kind, id)
  const ended = KINDS[kind].ended(order)
  assert.ok(ended || KINDS[kind].goingAhead(order), `${label}: neither going ahead nor refunded (${JSON.stringify([order.status, order.paymentStatus, order.fulfilmentStatus])})`)
  assert.equal(await count(id, "charge"), 1, `${label}: charged once`)
  assert.equal(await count(id, "refund"), ended ? 1 : 0, `${label}: refund matches the outcome`)
  assert.equal(order.refundStatus ?? "none", ended ? "refund_completed" : "none", `${label}: refund status matches`)
  assert.equal(order.events.filter((e) => e.status === KINDS[kind].paidEvent).length, 1, `${label}: marked paid once`)
  return ended
}

for (const kind of ["gift", "booking", "bill"] as const) {
  const k = KINDS[kind]

  describe(`${kind}: cancelling against the payment confirmation`, () => {
    it("an order still waiting for its payment can't be cancelled, and the payment still goes through", async () => {
      const order = await placedWithoutAnswer(kind)
      await assert.rejects(k.cancel(order._id), (e: { code?: string }) => e.code === "not_allowed")
      assert.ok(k.waiting(await load(kind, order._id)))
      assert.equal(await count(order._id, "refund"), 0)

      await confirmCharge(order._id)
      await k.settle(order, true)
      assert.equal(await assertConsistent(kind, order._id, "after the refusal"), false)
    })

    it("cancelling at the same moment as two confirmations: paid, or refunded once, never between", async () => {
      for (let round = 0; round < 12; round++) {
        const order = await placedWithoutAnswer(kind)
        await confirmCharge(order._id)
        // Half the rounds start together and half a moment later, so each side gets to win.
        const cancelling: Promise<unknown> = round % 2 ? setTimeout(round).then((): Promise<unknown> => k.cancel(order._id)) : k.cancel(order._id)
        const [cancel, ...settles] = await Promise.allSettled([cancelling, k.settle(order, true), k.settle(order, true)])
        for (const s of settles) assert.equal(s.status, "fulfilled", `round ${round}: a confirmation that lost isn't an error`)
        if (cancel.status === "rejected") {
          assert.ok(["not_allowed", "stale_state"].includes((cancel.reason as { code?: string }).code ?? ""), `round ${round}: refused with a reason, got ${cancel.reason}`)
        }
        const ended = await assertConsistent(kind, order._id, `round ${round}`)
        assert.equal(ended, cancel.status === "fulfilled", `round ${round}: the canceller is told the truth`)
      }
    })

    for (const ok of [true, false]) {
      it(`a ${ok ? "confirmation" : "failure"} held up until the order was paid, cancelled and refunded changes nothing`, async () => {
        const order = await placedWithoutAnswer(kind)
        await confirmCharge(order._id)
        // The slow worker has read the order as unpaid and is about to write.
        const reached = gate()
        const release = gate()
        const undo = stallFirstQuery(k.model() as { findOneAndUpdate: unknown }, "findOneAndUpdate", reached.open, release.passed)
        try {
          const slow = k.settle(order, ok)
          await reached.passed
          await k.settle(order, true)
          await k.cancel(order._id)
          const before = await load(kind, order._id)
          release.open()
          assert.equal(await slow, null, "the late one reports that it changed nothing")
          assert.deepEqual(await load(kind, order._id), before)
        } finally {
          release.open()
          undo()
        }
        assert.equal(await assertConsistent(kind, order._id, "after the late one"), true)
      })
    }

    it("provider notices about the charge after the refund, and the scheduled job, leave it refunded", async () => {
      const order = await placedWithoutAnswer(kind)
      await confirmCharge(order._id)
      await k.settle(order, true)
      await k.cancel(order._id)
      const before = await load(kind, order._id)
      const charge = (await M.PaymentAttempt.findOne({ subjectId: order._id, type: "charge" }).lean())!

      for (const [type, expected] of [["charge.succeeded", "processed"], ["charge.failed", "needs_review"]] as const) {
        const eventId = `evt_${randomUUID()}`
        const data = { idempotencyKey: charge.idempotencyKey, providerReference: charge.providerReference, amountCents: charge.amountCents, currency: "EUR" }
        const { event } = await records.recordProviderEvent({ provider: "test", eventId, type, payload: { id: eventId, type, data }, signatureVerified: true })
        assert.equal(await records.processProviderEvent(event._id), expected, type)
      }
      // The charge's own payment.succeeded event is only handled now, minutes later.
      await outbox.runOutbox(minutesFromNow(3))
      const now = await load(kind, order._id)
      assert.deepEqual([now.status, now.paymentStatus, now.fulfilmentStatus, now.events.length], [before.status, before.paymentStatus, before.fulfilmentStatus, before.events.length])
      assert.equal(await assertConsistent(kind, order._id, "after the notices"), true)
    })
  })
}

describe("booking: releasing an abandoned hold against the payment confirmation", () => {
  it("the hold released at the same moment the charge is confirmed: the booking still goes ahead, once, and can be cancelled with one refund", async () => {
    for (let round = 0; round < 8; round++) {
      const booking = await placedWithoutAnswer("booking")
      await Promise.all([holds.releaseAbandonedBookingHolds(minutesFromNow(16)), confirmCharge(booking._id).then(() => KINDS.booking.settle(booking, true))])
      // If the release won, the payment's own event lifts the booking again.
      await outbox.runOutbox(minutesFromNow(3))
      assert.equal(await assertConsistent("booking", booking._id, `round ${round}`), false)

      await KINDS.booking.cancel(booking._id)
      assert.equal(await assertConsistent("booking", booking._id, `round ${round}, cancelled`), true)
    }
  })
})
