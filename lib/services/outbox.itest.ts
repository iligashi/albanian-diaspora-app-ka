/**
 * The transactional outbox against a real (in-memory) MongoDB: events are written with
 * the change they describe, relayed exactly once, and the payment consumer moves an
 * order on when its checkout didn't. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

type Provider = import("../payments").PaymentProvider

let M: typeof import("../models")
let orders: typeof import("./orders")
let outbox: typeof import("./outbox")
let relay: typeof import("./outbox-relay")
let core: typeof import("./core")
let card: Provider
let realCharge: Provider["charge"]
let server: MongoMemoryServer
let arben: string
let mom: string
let floraProduct: string
let floraUser: Types.ObjectId
let offeringId: string

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  outbox = await import("./outbox")
  relay = await import("./outbox-relay")
  core = await import("./core")
  card = (await import("../payments")).paymentProvider()
  realCharge = card.charge
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("outbox-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  floraUser = flora.user
  floraProduct = (await M.Product.findOne({ vendor: flora._id }).lean())!._id.toString()
  const providers = await M.Vendor.find({ kind: "services", status: "approved", serviceCities: "Prishtinë" }).lean()
  offeringId = (await M.Offering.findOne({ active: true, vendor: { $in: providers.map((v) => v._id) } }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  card.charge = realCharge
})

const daysAhead = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
const gift = () => ({ productId: floraProduct, quantity: 1, recipientId: mom, deliveryDate: daysAhead(2), message: "Për ty, mami" })
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000)
const eventsOf = (id: Types.ObjectId | string) => M.OutboxEvent.find({ "aggregate.id": String(id) }).sort({ occurredAt: 1 }).lean()
const vendorNotices = (reference: string) => M.Notification.countDocuments({ user: floraUser, title: "New gift order", body: { $regex: `^${reference}:` } })

/** Places a gift order whose checkout stops right after the charge: the order update never happens. */
async function orderInterruptedAfterCharge() {
  const update = M.GiftOrder.findOneAndUpdate.bind(M.GiftOrder)
  M.GiftOrder.findOneAndUpdate = (() => {
    throw new Error("process stopped")
  }) as unknown as typeof M.GiftOrder.findOneAndUpdate
  try {
    await assert.rejects(orders.placeGiftOrder(arben, gift()), /process stopped/)
  } finally {
    M.GiftOrder.findOneAndUpdate = update
  }
  return (await M.GiftOrder.findOne({ customer: arben }).sort({ createdAt: -1 }).lean())!
}

describe("writing events", () => {
  it("a placed order's payment and status change are each recorded as one event, relayed, and gone from the documents", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!
    const [paid] = await eventsOf(order._id)
    assert.equal(paid.type, "gift_order.paid")
    assert.equal(paid.correlationId, attempt.correlationId)
    assert.deepEqual(paid.data, { reference: order.reference, machine: "gift_payment", from: "awaiting_payment", to: "paid", actor: "system" })
    const [payment] = await eventsOf(attempt._id)
    assert.equal(payment.type, "payment.succeeded")
    assert.equal(payment.producer, "payments")
    assert.equal((await M.GiftOrder.findById(order._id).select("+outbox").lean())!.outbox?.length ?? 0, 0)
    assert.equal((await M.PaymentAttempt.findById(attempt._id).select("+outbox").lean())!.outbox?.length ?? 0, 0)
  })

  it("events carry ids and amounts, not the family's personal details", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!
    const text = JSON.stringify([...(await eventsOf(order._id)), ...(await eventsOf(attempt._id))])
    for (const personal of [order.recipient.fullName, order.recipient.addressLine, order.recipient.phone, "Për ty, mami"]) {
      if (personal) assert.ok(!text.includes(personal), `event mentions ${personal}`)
    }
  })

  it("an event relayed twice (a crash between storing it and clearing it) is stored once", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    const [event] = await eventsOf(order._id)
    const { _id, type, version, occurredAt, producer, aggregate, correlationId, data } = event
    await M.GiftOrder.updateOne({ _id: order._id }, { $push: { outbox: { id: _id, type, version, occurredAt, producer, aggregate, correlationId, data } } })
    await Promise.all([relay.relayAllOutboxes(), relay.relayAllOutboxes()])
    assert.equal(await M.OutboxEvent.countDocuments({ _id }), 1)
    assert.equal((await M.GiftOrder.findById(order._id).select("+outbox").lean())!.outbox?.length ?? 0, 0)
  })
})

describe("moving orders on from their payments", () => {
  it("an order whose checkout stopped after a successful charge is paid by the scheduled job, and the shop told once", async () => {
    const order = await orderInterruptedAfterCharge()
    assert.equal(order.paymentStatus, "awaiting_payment")
    assert.equal((await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!.status, "succeeded")

    // Checkout is given time to finish by itself first.
    await outbox.runOutbox()
    assert.equal((await M.GiftOrder.findById(order._id).lean())!.paymentStatus, "awaiting_payment")

    // Overlapping runs: the move is compare-and-set, so it happens once.
    await Promise.all([outbox.runOutbox(minutesFromNow(3)), outbox.runOutbox(minutesFromNow(3))])
    const paid = (await M.GiftOrder.findById(order._id).lean())!
    assert.equal(paid.paymentStatus, "paid")
    assert.equal(paid.fulfilmentStatus, "pending_acceptance")
    assert.equal(await vendorNotices(order.reference), 1)
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!
    const [payment] = await eventsOf(attempt._id)
    assert.equal(payment.status, "done")
    assert.deepEqual([...payment.consumed].sort(), ["orders.settle-payment", "wallet.reward-referral"])
  })

  it("an order checkout finished itself is left alone, and nobody is told twice", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    await outbox.runOutbox(minutesFromNow(3))
    assert.equal(await vendorNotices(order.reference), 1)
    assert.equal((await M.GiftOrder.findById(order._id).lean())!.events.filter((e) => e.status === "paid").length, 1)
  })

  it("a payment answered late, after it was given up as unknown, moves its order on", async () => {
    card.charge = async () => {
      throw new Error("timeout")
    }
    await assert.rejects(orders.placeGiftOrder(arben, gift()))
    const order = (await M.GiftOrder.findOne({ customer: arben }).sort({ createdAt: -1 }).lean())!
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!
    await (await import("./payment-records")).settlePaymentAttempts(minutesFromNow(16))
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "unknown")

    // The answer arrives (a webhook, task 22).
    await core.completeAttempt((await M.PaymentAttempt.findById(attempt._id).lean())!, { ok: true, providerReference: "test_ch_late_outbox" })
    await outbox.runOutbox(minutesFromNow(3))
    assert.equal((await M.GiftOrder.findById(order._id).lean())!.paymentStatus, "paid")
  })

  it("a declined charge whose checkout stopped leaves the order payment_failed, not waiting forever", async () => {
    card.charge = async () => ({ ok: false, reason: "Card expired" })
    const order = await orderInterruptedAfterCharge()
    await outbox.runOutbox(minutesFromNow(3))
    const failed = (await M.GiftOrder.findById(order._id).lean())!
    assert.equal(failed.paymentStatus, "payment_failed")
    assert.equal(failed.events.at(-1)!.note, "Card expired")
  })

  it("a late success for a booking whose slot was taken meanwhile goes to support, not to a double booking", async () => {
    const date = daysAhead(11)
    const input = { offeringId, recipientId: mom, date, timeSlot: "16:00–18:00" as const, notes: undefined }
    card.charge = async () => {
      throw new Error("timeout")
    }
    await assert.rejects(orders.requestBooking(arben, input))
    card.charge = realCharge
    const given = (await M.Booking.findOne({ customer: arben, date: (await import("../domain/deadlines")).kosovoDay(date) }).sort({ createdAt: -1 }).lean())!
    // Given up, and the slot booked by someone else.
    await M.Booking.updateOne({ _id: given._id }, { $set: { status: "payment_failed" } })
    await orders.requestBooking(arben, input)
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: given._id }).lean())!
    await core.completeAttempt(attempt, { ok: true, providerReference: "test_ch_slot_gone" })

    await outbox.runOutbox(minutesFromNow(3))
    assert.equal((await M.Booking.findById(given._id).lean())!.status, "payment_failed")
    assert.ok((await M.Notification.countDocuments({ title: `Refund ${given.reference}?` })) >= 1)
    const [payment] = await eventsOf(attempt._id)
    assert.equal(payment.status, "done")
  })
})

describe("notices", () => {
  it("a shop notice that fails after the order is marked paid is retried, and sent once", async () => {
    const create = M.Notification.create.bind(M.Notification)
    M.Notification.create = (async () => {
      throw new Error("notifications unavailable")
    }) as unknown as typeof M.Notification.create
    let order
    try {
      // Checkout still succeeds: the order is paid, and the notice is owed by its event.
      order = await orders.placeGiftOrder(arben, gift())
    } finally {
      M.Notification.create = create
    }
    assert.equal(order.paymentStatus, "paid")
    assert.equal(await vendorNotices(order.reference), 0)
    const [paid] = await eventsOf(order._id)
    assert.equal(paid.status, "pending")
    assert.match(paid.lastError!, /orders.announce-paid: notifications unavailable/)

    const retryAt = new Date(paid.nextAttemptAt.getTime() + 1000)
    await Promise.all([outbox.runOutbox(retryAt), outbox.runOutbox(retryAt)])
    await outbox.runOutbox(new Date(retryAt.getTime() + 3_600_000))
    assert.equal(await vendorNotices(order.reference), 1)
    assert.equal((await M.OutboxEvent.findById(paid._id).lean())!.status, "done")
  })

  it("checkout's notice goes out straight away, not at the next scheduled run", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    assert.equal(await vendorNotices(order.reference), 1)
    const [paid] = await eventsOf(order._id)
    assert.equal(paid.status, "done")
  })
})

describe("retries", () => {
  it("a consumer that keeps failing backs off, then is marked failed and support is told once", async () => {
    const order = await orderInterruptedAfterCharge()
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!
    const findById = M.GiftOrder.findById.bind(M.GiftOrder)
    M.GiftOrder.findById = (() => {
      throw new Error("database unavailable")
    }) as unknown as typeof M.GiftOrder.findById
    try {
      let at = minutesFromNow(3)
      await outbox.runOutbox(at)
      let event = (await eventsOf(attempt._id))[0]
      assert.equal(event.attempts, 1)
      assert.match(event.lastError!, /orders.settle-payment: database unavailable/)
      assert.ok(event.nextAttemptAt > at, "backs off")
      for (let i = 1; i < outbox.MAX_OUTBOX_ATTEMPTS; i++) {
        at = new Date(event.nextAttemptAt.getTime() + 1000)
        await outbox.runOutbox(at)
        event = (await eventsOf(attempt._id))[0]
      }
      assert.equal(event.status, "failed")
      await outbox.runOutbox(minutesFromNow(600))
    } finally {
      M.GiftOrder.findById = findById
    }
    const admins = await M.User.countDocuments({ role: "admin", status: "active" })
    assert.equal(await M.Notification.countDocuments({ title: "Check event payment.succeeded", body: { $regex: String(attempt._id) } }), admins)
  })

  it("after an error, only the consumers still owed run again", async () => {
    const order = await orderInterruptedAfterCharge()
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id }).lean())!
    await outbox.runOutbox(minutesFromNow(3))
    const [event] = await eventsOf(attempt._id)
    assert.equal(event.status, "done")
    // Handled again (a replay): nothing is owed, so nothing runs.
    await M.OutboxEvent.updateOne({ _id: event._id }, { $set: { status: "pending" } })
    await outbox.dispatchOutboxEvent((await M.OutboxEvent.findById(event._id).lean())!, minutesFromNow(4))
    assert.equal(await vendorNotices(order.reference), 1)
  })
})
