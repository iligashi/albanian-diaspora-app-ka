/**
 * The gift order state machine through the real services and a real (in-memory)
 * MongoDB (roadmap task 15): every change is recorded with where it came from and
 * an id shared with its ledger entries, refused moves leave the order untouched and
 * say why with a stable code, and two people acting at once can't both win.
 * Run with `npm run test:integration`.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let W: typeof import("../domain/workflow")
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
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("transition-tests"))
  await (await import("../seed")).seedDemoData()
  const arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  customer = { id: arben._id.toString(), role: "customer" }
  vendor = { id: (await M.User.findOne({ email: "flora@demo.test" }).lean())!._id.toString(), role: "vendor" }
  admin = { id: (await M.User.findOne({ role: "admin" }).lean())!._id.toString(), role: "admin" }
  const flora = (await M.Vendor.findOne({ user: vendor.id }).lean())!
  productId = (await M.Product.findOne({ vendor: flora._id, active: true }).lean())!._id.toString()
  recipientId = (await M.Recipient.findOne({ owner: arben._id, city: { $in: flora.serviceCities } }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

const place = () => orders.placeGiftOrder(customer.id, { productId, quantity: 1, recipientId, deliveryDate: inDays(3), message: undefined })
const reload = async (id: Types.ObjectId) => (await M.GiftOrder.findById(id).lean())!
const addPhoto = (id: Types.ObjectId) => M.GiftOrder.updateOne({ _id: id }, { $push: { proofPhotos: new Types.ObjectId() } })

describe("every change is recorded with where it came from", () => {
  it("records from, actor, by and a correlation id on each event, and links the charge to placing the order", async () => {
    const order = await place()
    await orders.updateGiftOrder(vendor, order._id.toString(), "accepted")
    await orders.updateGiftOrder(vendor, order._id.toString(), "out_for_delivery")
    await addPhoto(order._id)
    await orders.updateGiftOrder(vendor, order._id.toString(), "delivered")

    const { events } = await reload(order._id)
    assert.deepEqual(
      events.map((e) => [e.from ?? null, e.status, e.actor]),
      [
        [null, "awaiting_payment", "customer"],
        ["awaiting_payment", "placed", "system"],
        ["placed", "accepted", "vendor"],
        ["accepted", "out_for_delivery", "vendor"],
        ["out_for_delivery", "delivered", "vendor"],
      ],
    )
    assert.ok(events.every((e) => typeof e.correlationId === "string" && e.correlationId.length > 0))
    assert.equal(events[2].by?.toString(), vendor.id)
    // Placing the order is one operation: both its events and the charge share an id.
    const charge = (await M.Transaction.findOne({ subjectId: order._id, type: "charge" }).lean())!
    assert.equal(events[0].correlationId, events[1].correlationId)
    assert.equal(charge.correlationId, events[1].correlationId)
    // Each later change is its own operation.
    assert.equal(new Set(events.slice(1).map((e) => e.correlationId)).size, 4)
  })

  it("links a cancellation to its refund", async () => {
    const order = await place()
    await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    const cancelled = (await reload(order._id)).events.at(-1)!
    const refund = (await M.Transaction.findOne({ subjectId: order._id, type: "refund" }).lean())!
    assert.equal(refund.correlationId, cancelled.correlationId)
    assert.equal(cancelled.from, "placed")
  })
})

describe("refused moves leave the order untouched and say why", () => {
  it("delivered needs a photo: guard_failed, then allowed once there is one", async () => {
    const order = await place()
    await orders.updateGiftOrder(vendor, order._id.toString(), "accepted")
    await orders.updateGiftOrder(vendor, order._id.toString(), "out_for_delivery")
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "delivered"), { name: "TransitionError", code: "guard_failed" })
    assert.equal((await reload(order._id)).status, "out_for_delivery")
    await addPhoto(order._id)
    assert.equal((await orders.updateGiftOrder(vendor, order._id.toString(), "delivered")).status, "delivered")
  })

  it("a support cancellation without a reason: reason_required", async () => {
    const order = await place()
    await assert.rejects(orders.updateGiftOrder(admin, order._id.toString(), "cancelled", " "), { code: "reason_required" })
    assert.equal((await reload(order._id)).status, "placed")
  })

  it("a finished order can't be moved anywhere by anyone: not_allowed, no event, no money", async () => {
    const order = await place()
    await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    const before = await reload(order._id)
    const ledger = await M.Transaction.countDocuments({ subjectId: order._id })
    for (const user of [customer, vendor, admin]) {
      for (const to of W.GIFT_STATUSES) {
        await assert.rejects(orders.updateGiftOrder(user, order._id.toString(), to, "A long enough reason"), { name: "TransitionError", code: "not_allowed" }, `${user.role} → ${to}`)
      }
    }
    const after = await reload(order._id)
    assert.equal(after.status, "cancelled")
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
    await assert.rejects(transition({ model: M.GiftOrder, machine: W.giftMachine, doc: stale, to: "cancelled", actor: "customer" }), { name: "TransitionError", code: "stale_state" })
    assert.equal((await reload(order._id)).status, "accepted")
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
      assert.equal(final.events.length, 3, `round ${round}: one change recorded`)
      const refunds = await M.Transaction.countDocuments({ subjectId: order._id, type: "refund" })
      assert.equal(refunds, final.status === "cancelled" ? 1 : 0, `round ${round}: refund matches the outcome`)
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
