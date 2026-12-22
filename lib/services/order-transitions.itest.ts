/**
 * The gift order payment and fulfilment machines through the real services and a
 * real (in-memory) MongoDB (roadmap tasks 15 and 16): every change is recorded with
 * where it came from and an id shared with its ledger entries, refused moves leave
 * the order untouched and say why with a stable code, two people acting at once
 * can't both win, refunds move the payment only once the money is back, problems go
 * to support, and missed deadlines alert support without changing the order.
 * Run with `npm run test:integration`.
 */
import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let W: typeof import("../domain/workflow")
let adminOrders: typeof import("./admin-orders")
let escalations: typeof import("./escalations")
let server: MongoMemoryServer
let customer: { id: string; role: "customer" }
let vendor: { id: string; role: "vendor" }
let admin: { id: string; role: "admin" }
let productId: string
let recipientId: string

const inDays = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  W = await import("../domain/workflow")
  adminOrders = await import("./admin-orders")
  escalations = await import("./escalations")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("transition-tests"))
  await (await import("../seed")).seedDemoData()
  // The indexes production has (unique keys the services rely on), built before any test runs.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  customer = { id: arben._id.toString(), role: "customer" }
  vendor = { id: (await M.User.findOne({ email: "flora@demo.test" }).lean())!._id.toString(), role: "vendor" }
  admin = { id: (await M.User.findOne({ role: "admin" }).lean())!._id.toString(), role: "admin" }
  const flora = (await M.Vendor.findOne({ user: vendor.id }).lean())!
  productId = (await M.Product.findOne({ vendor: flora._id, active: true }).lean())!._id.toString()
  recipientId = (await M.Recipient.findOne({ owner: arben._id, city: { $in: flora.serviceCities } }).lean())!._id.toString()
})

// One customer places every order here, more than an hour allows.
beforeEach(async () => {
  await M.RateLimit.deleteMany({})
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

const place = () => orders.placeGiftOrder(customer.id, { productId, quantity: 1, recipientId, deliveryDate: inDays(3), message: undefined })
const reload = async (id: Types.ObjectId) => (await M.GiftOrder.findById(id).lean())!
/** As if the delivery day had come: a gift only goes out for delivery on its day. */
const deliveryDayComes = (id: Types.ObjectId) => M.GiftOrder.collection.updateOne({ _id: id }, { $set: { deliveryDate: inDays(0) } })
/** Walks a paid order through the shop's steps up to `to`, going out on the delivery day. */
async function walk(id: Types.ObjectId, to: "accepted" | "preparing" | "ready" | "dispatched") {
  const steps = ["accepted", "preparing", "ready", "dispatched"] as const
  for (const step of steps.slice(0, steps.indexOf(to) + 1)) {
    if (step === "dispatched") await deliveryDayComes(id)
    await orders.updateGiftOrder(vendor, id.toString(), step)
  }
}
const addPhoto = (id: Types.ObjectId) => M.GiftOrder.updateOne({ _id: id }, { $push: { proofPhotos: new Types.ObjectId() } })

describe("every change is recorded with where it came from", () => {
  it("records machine, from, actor, by and a correlation id on each event, and links the charge to paying", async () => {
    const order = await place()
    await walk(order._id, "dispatched")
    await addPhoto(order._id)
    await orders.updateGiftOrder(vendor, order._id.toString(), "delivered")

    const { events } = await reload(order._id)
    assert.deepEqual(
      events.map((e) => [e.machine, e.from ?? null, e.status, e.actor]),
      [
        ["gift_payment", null, "awaiting_payment", "customer"],
        ["gift_payment", "awaiting_payment", "paid", "system"],
        ["gift_fulfilment", null, "pending_acceptance", "system"],
        ["gift_fulfilment", "pending_acceptance", "accepted", "vendor"],
        ["gift_fulfilment", "accepted", "preparing", "vendor"],
        ["gift_fulfilment", "preparing", "ready", "vendor"],
        ["gift_fulfilment", "ready", "dispatched", "vendor"],
        ["gift_fulfilment", "dispatched", "delivered", "vendor"],
      ],
    )
    assert.ok(events.every((e) => typeof e.correlationId === "string" && e.correlationId.length > 0))
    assert.equal(events[3].by?.toString(), vendor.id)
    // Placing and paying is one operation: its events and the charge share an id.
    const charge = (await M.Transaction.findOne({ subjectId: order._id, type: "charge" }).lean())!
    assert.equal(new Set(events.slice(0, 3).map((e) => e.correlationId)).size, 1)
    assert.equal(charge.correlationId, events[1].correlationId)
    // Each later change is its own operation.
    assert.equal(new Set(events.slice(2).map((e) => e.correlationId)).size, 6)
  })

  it("links a cancellation, its refund and the payment becoming refunded", async () => {
    const order = await place()
    const updated = await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    assert.equal(updated.fulfilmentStatus, "cancelled")
    assert.equal(updated.paymentStatus, "refunded")
    assert.equal(updated.refundStatus, "refund_completed")
    // The cancellation opens the refund in its own update; completing it moves the payment in another.
    const [cancelled, opened, completed, refunded] = updated.events.slice(-4)
    assert.deepEqual([cancelled.machine, cancelled.from, cancelled.status], ["gift_fulfilment", "pending_acceptance", "cancelled"])
    assert.deepEqual([opened.machine, opened.status, opened.actor], ["refund", "refund_pending", "customer"])
    assert.deepEqual([completed.machine, completed.from, completed.status, completed.actor], ["refund", "refund_pending", "refund_completed", "system"])
    assert.deepEqual([refunded.machine, refunded.status, refunded.actor], ["gift_payment", "refunded", "system"])
    const refund = (await M.Transaction.findOne({ subjectId: order._id, type: "refund" }).lean())!
    // One operation: the cancellation, its refund in the ledger, and every step of the refund.
    for (const e of [opened, completed, refunded, refund]) assert.equal(e.correlationId, cancelled.correlationId)
  })
})

describe("payment and fulfilment stay separate", () => {
  it("a failed payment never starts fulfilment, so there is nothing for the shop to act on", async () => {
    const order = await place()
    await M.GiftOrder.collection.updateOne({ _id: order._id }, { $set: { paymentStatus: "payment_failed" }, $unset: { fulfilmentStatus: "" } })
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "accepted"), { name: "TransitionError", code: "not_allowed" })
  })

  it("fulfilment only moves while the order is paid", async () => {
    const order = await place()
    // An inconsistent record (refunded money, live fulfilment) must not be fulfilled.
    await M.GiftOrder.collection.updateOne({ _id: order._id }, { $set: { paymentStatus: "refunded" } })
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "accepted"), { code: "stale_state" })
    assert.equal((await reload(order._id)).fulfilmentStatus, "pending_acceptance")
  })

  it("flags a cancelled order whose refund didn't go through", async () => {
    const order = await place()
    await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    const listed = async () => (await adminOrders.findGiftOrders({ view: "attention" })).orders.find((o) => o.reference === order.reference)
    assert.equal(await listed(), undefined)
    // As if the provider had refused the refund: fulfilment ended, money still paid.
    await M.GiftOrder.collection.updateOne({ _id: order._id }, { $set: { paymentStatus: "paid" } })
    assert.equal((await listed())?.attention, "refund_failed")
  })
})

describe("a gift goes out on its delivery day", () => {
  it("won't let the shop send it out early, and says so", async () => {
    const order = await place()
    await walk(order._id, "ready")
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "dispatched"), { code: "guard_failed", message: /delivery day/ })
    assert.equal((await reload(order._id)).fulfilmentStatus, "ready")

    await deliveryDayComes(order._id)
    assert.equal((await orders.updateGiftOrder(vendor, order._id.toString(), "dispatched")).fulfilmentStatus, "dispatched")
  })
})

describe("problems go to support", () => {
  it("the shop reports a problem with a reason; support is told and decides", async () => {
    const order = await place()
    await walk(order._id, "dispatched")
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "exception"), { code: "reason_required" })
    await orders.updateGiftOrder(vendor, order._id.toString(), "exception", "Nobody home, phone off")
    const adminUser = (await M.User.findOne({ role: "admin" }).lean())!
    assert.ok(await M.Notification.exists({ user: adminUser._id, title: `Problem with ${order.reference}` }))
    assert.equal((await adminOrders.findGiftOrders({ view: "attention" })).orders.find((o) => o.reference === order.reference)?.attention, "exception")

    // The shop can't move it on by itself, not even to delivered.
    for (const to of ["dispatched", "delivered", "cancelled"] as const) {
      await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), to, "A long enough reason"), { code: "not_allowed" })
    }
    // Support sends it back out; the shop delivers with a photo as usual.
    await orders.updateGiftOrder(admin, order._id.toString(), "dispatched")
    await addPhoto(order._id)
    assert.equal((await orders.updateGiftOrder(vendor, order._id.toString(), "delivered")).fulfilmentStatus, "delivered")
  })

  it("support can confirm delivery without a photo, but must say how they know", async () => {
    const order = await place()
    await walk(order._id, "accepted")
    await orders.updateGiftOrder(admin, order._id.toString(), "exception", "Shop's camera broken")
    await assert.rejects(orders.updateGiftOrder(admin, order._id.toString(), "delivered"), { code: "reason_required" })
    const done = await orders.updateGiftOrder(admin, order._id.toString(), "delivered", "Recipient confirmed by phone")
    assert.equal(done.fulfilmentStatus, "delivered")
    assert.equal(done.events.at(-1)?.note, "Recipient confirmed by phone")
  })
})

describe("missed deadlines alert support once and change nothing else", () => {
  it("records the missed deadline, alerts support and the shop, and leaves the order and money alone", async () => {
    const order = await place()
    const at = (hours: number) => new Date(Date.now() + hours * 3_600_000)
    const mine = async (now: Date) => {
      await escalations.escalateMissedDeadlines(now)
      return reload(order._id)
    }
    // Before the acceptance deadline (12h after payment, delivery days away): nothing.
    assert.equal((await mine(at(11))).escalations.length, 0)
    const late = await mine(at(13))
    assert.deepEqual(late.escalations.map((e) => e.deadline), ["acceptance"])
    assert.ok(await M.Notification.exists({ title: `Late: ${order.reference}` }))
    assert.ok(await M.Notification.exists({ title: `Please answer ${order.reference}` }))
    // Running again (or from two schedulers at once) doesn't alert twice.
    await Promise.all([mine(at(14)), mine(at(14))])
    assert.equal((await reload(order._id)).escalations.length, 1)
    assert.equal(await M.Notification.countDocuments({ title: `Please answer ${order.reference}` }), 1)
    // No automatic cancellation or refund.
    const after = await reload(order._id)
    assert.equal(after.fulfilmentStatus, "pending_acceptance")
    assert.equal(after.paymentStatus, "paid")
    assert.equal(await M.Transaction.countDocuments({ subjectId: order._id, type: "refund" }), 0)

    assert.ok(after.escalations[0].notifiedAt, "marked sent")

    // The next step has its own deadline: out for delivery by 16:00 Kosovo time on the day.
    await orders.updateGiftOrder(vendor, order._id.toString(), "accepted")
    assert.deepEqual((await mine(at(24 * 5))).escalations.map((e) => e.deadline), ["acceptance", "dispatch"])
  })
})

describe("an alert that wasn't sent is retried, not lost", () => {
  it("resends a claimed but unsent alert once its claim is stale, and leaves a fresh claim alone", async () => {
    const order = await place()
    const late = new Date(Date.now() + 13 * 3_600_000)
    // As if a run had claimed the alert and then crashed before sending it.
    await M.GiftOrder.updateOne({ _id: order._id }, { $push: { escalations: { deadline: "acceptance", at: late, alertingAt: late } } })

    await escalations.escalateMissedDeadlines(new Date(late.getTime() + 60_000))
    assert.equal(await M.Notification.countDocuments({ title: `Late: ${order.reference}` }), 0, "a claim younger than the retry window may still be sending")

    await escalations.escalateMissedDeadlines(new Date(late.getTime() + escalations.ALERT_RETRY_AFTER_MS + 60_000))
    assert.ok(await M.Notification.exists({ title: `Late: ${order.reference}` }))
    const [entry] = (await reload(order._id)).escalations
    assert.ok(entry.notifiedAt)
    assert.equal(entry.at.getTime(), late.getTime(), "keeps when the deadline was first recorded")
    assert.equal((await reload(order._id)).escalations.length, 1)
  })
})

describe("refused moves leave the order untouched and say why", () => {
  it("delivered needs a photo: guard_failed, then allowed once there is one", async () => {
    const order = await place()
    await walk(order._id, "dispatched")
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "delivered"), { name: "TransitionError", code: "guard_failed" })
    assert.equal((await reload(order._id)).fulfilmentStatus, "dispatched")
    await addPhoto(order._id)
    assert.equal((await orders.updateGiftOrder(vendor, order._id.toString(), "delivered")).fulfilmentStatus, "delivered")
  })

  it("a support cancellation without a reason: reason_required", async () => {
    const order = await place()
    await assert.rejects(orders.updateGiftOrder(admin, order._id.toString(), "cancelled", " "), { code: "reason_required" })
    assert.equal((await reload(order._id)).fulfilmentStatus, "pending_acceptance")
  })

  it("a finished order can't be moved anywhere by anyone: not_allowed, no event, no money", async () => {
    const order = await place()
    await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    const before = await reload(order._id)
    const ledger = await M.Transaction.countDocuments({ subjectId: order._id })
    for (const user of [customer, vendor, admin]) {
      for (const to of W.FULFILMENT_STATUSES) {
        await assert.rejects(orders.updateGiftOrder(user, order._id.toString(), to, "A long enough reason"), { name: "TransitionError", code: "not_allowed" }, `${user.role} → ${to}`)
      }
    }
    const after = await reload(order._id)
    assert.equal(after.fulfilmentStatus, "cancelled")
    assert.equal(after.paymentStatus, "refunded")
    assert.equal(after.events.length, before.events.length)
    assert.equal(await M.Transaction.countDocuments({ subjectId: order._id }), ledger)
  })
})

describe("two people acting at once can't both win", () => {
  it("an update based on an old read fails with stale_state", async () => {
    const order = await place()
    const { transition } = await import("./core")
    const stale = await reload(order._id)
    await orders.updateGiftOrder(vendor, order._id.toString(), "accepted")
    await assert.rejects(
      transition({ model: M.GiftOrder, machine: W.giftFulfilmentMachine, field: "fulfilmentStatus", doc: stale, to: "cancelled", actor: "customer" }),
      { name: "TransitionError", code: "stale_state" },
    )
    assert.equal((await reload(order._id)).fulfilmentStatus, "accepted")
  })

  it("the customer cancelling while the shop accepts: exactly one wins, at most one refund", async () => {
    for (let round = 0; round < 10; round++) {
      const order = await place()
      const id = order._id.toString()
      const results = await Promise.allSettled([orders.updateGiftOrder(customer, id, "cancelled"), orders.updateGiftOrder(vendor, id, "accepted")])
      const won = results.filter((r) => r.status === "fulfilled")
      assert.equal(won.length, 1, `round ${round}: exactly one change wins`)
      for (const r of results) {
        if (r.status === "rejected") assert.ok(["stale_state", "not_allowed"].includes((r.reason as { code?: string }).code ?? ""), `round ${round}: loser says why`)
      }
      const final = await reload(order._id)
      const cancelled = final.fulfilmentStatus === "cancelled"
      // Three events from paying, then one change (plus, when cancelled, the refund opened, completed and the payment refunded).
      assert.equal(final.events.length, cancelled ? 7 : 4, `round ${round}: one change recorded`)
      assert.equal(final.paymentStatus, cancelled ? "refunded" : "paid", `round ${round}: payment matches the outcome`)
      const refunds = await M.Transaction.countDocuments({ subjectId: order._id, type: "refund" })
      assert.equal(refunds, cancelled ? 1 : 0, `round ${round}: refund matches the outcome`)
    }
  })

  it("support cancelling twice at once refunds once", async () => {
    const order = await place()
    const id = order._id.toString()
    const results = await Promise.allSettled([orders.updateGiftOrder(admin, id, "cancelled", "Shop closed"), orders.updateGiftOrder(admin, id, "cancelled", "Shop closed")])
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
    assert.equal(await M.Transaction.countDocuments({ subjectId: order._id, type: "refund" }), 1)
  })
})
