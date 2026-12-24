/**
 * Who looks after a gift order, and the queues support works from (roadmap DC-05), through
 * the real services and a real (in-memory) MongoDB. Run with `npm run test:integration`.
 */
import { after, before, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import type { GiftOrderView } from "./admin-orders"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let owners: typeof import("./order-owners")
let list: typeof import("./admin-orders")
let outbox: typeof import("./outbox")
let server: MongoMemoryServer
let shop: Types.ObjectId
let admin: string

const HOUR = 3_600_000
const ago = (hours: number) => new Date(Date.now() - hours * HOUR)
const inDays = (n: number) => {
  const d = new Date(Date.now() + n * 24 * HOUR)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

before(async () => {
  M = await import("../models")
  owners = await import("./order-owners")
  list = await import("./admin-orders")
  outbox = await import("./outbox")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("order-owner-tests"))
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

beforeEach(async () => {
  await Promise.all([M.GiftOrder, M.Vendor, M.OutboxEvent, M.Notification, M.ProblemResolution].map((m) => m.collection.deleteMany({})))
  shop = await newShop({ status: "approved" })
  admin = await newUser()
})

let n = 0
async function newUser(over: Record<string, unknown> = {}) {
  const _id = new Types.ObjectId()
  await M.User.collection.insertOne({ _id, firstName: "Test", lastName: `User${++n}`, email: `owner-${n}@example.com`, role: "admin", status: "active", ...over } as never)
  return _id.toString()
}
async function newShop(over: Record<string, unknown>) {
  const _id = new Types.ObjectId()
  await M.Vendor.collection.insertOne({ _id, user: new Types.ObjectId(), businessName: `Shop ${++n}`, ...over } as never)
  return _id
}
/** A paid order at `step`, placed an hour ago for delivery in five days unless told otherwise. */
async function newOrder(fulfilmentStatus: string | undefined, over: Record<string, unknown> = {}) {
  const _id = new Types.ObjectId()
  const placed = (over.createdAt as Date | undefined) ?? ago(1)
  await M.GiftOrder.collection.insertOne({
    _id,
    reference: `GF-OWN${++n}`,
    customer: new Types.ObjectId(),
    vendor: shop,
    recipient: { fullName: "Test Recipient", city: "Prishtinë" },
    items: [],
    totalCents: 2500,
    paymentStatus: "paid",
    ...(fulfilmentStatus && { fulfilmentStatus }),
    deliveryDate: inDays(5),
    createdAt: placed,
    events: [{ status: "paid", at: placed }],
    ...over,
  } as never)
  return _id.toString()
}
const read = async (id: string) => (await M.GiftOrder.findById(id).lean())!
const idsIn = async (view: GiftOrderView, viewerId = admin) => (await list.findGiftOrders({ view, viewerId })).orders.map((o) => o.id)
const rowOf = async (id: string) => (await list.findGiftOrders({ view: "all" })).orders.find((o) => o.id === id)!
const noticesTo = (user: string) => M.Notification.countDocuments({ user, dedupeKey: { $regex: "^order-assigned:" } })

describe("the queues", () => {
  it("each hold their own kind of problem, together make up Needs attention, and match their counts", async () => {
    const suspended = await newShop({ status: "suspended", statusChangedAt: ago(1) })
    const onTrack = await newOrder("pending_acceptance")
    const expected = {
      unaccepted: [await newOrder("pending_acceptance", { createdAt: ago(20) })],
      overdue: [await newOrder("ready", { deliveryDate: inDays(-2) }), await newOrder("dispatched", { deliveryDate: inDays(-2) })],
      reported: [await newOrder("exception")],
      failed: [await newOrder(undefined), await newOrder("accepted", { vendor: suspended }), await newOrder("cancelled", { refundStatus: "refund_failed" }), await newOrder("rejected", { refundStatus: "refund_pending" })],
    }
    await newOrder("delivered")
    await newOrder("cancelled", { paymentStatus: "refunded", refundStatus: "refund_completed" })
    await newOrder(undefined, { paymentStatus: "awaiting_payment" })

    const counts = await list.giftQueueCounts(admin)
    for (const [queue, ids] of Object.entries(expected)) {
      assert.deepEqual((await idsIn(queue as GiftOrderView)).sort(), ids.sort(), queue)
      assert.equal(counts[queue as keyof typeof expected], ids.length, queue)
    }
    const attention = await idsIn("attention")
    assert.deepEqual(attention.toSorted(), Object.values(expected).flat().sort())
    assert.equal(counts.attention, attention.length)
    assert.ok(!attention.includes(onTrack))
  })

  it("list what's due first at the top", async () => {
    const later = await newOrder("exception", { events: [{ status: "exception", at: ago(1) }], deliveryDate: inDays(1) })
    const sooner = await newOrder("exception", { events: [{ status: "exception", at: ago(5) }], deliveryDate: inDays(9) })
    assert.deepEqual(await idsIn("reported"), [sooner, later])
  })

  it("drop a never-sent order once support marked it handled", async () => {
    const id = await newOrder(undefined)
    assert.deepEqual(await idsIn("failed"), [id])
    await M.ProblemResolution.collection.insertOne({ key: `reconcile:paid_not_fulfilling:gift:${id}`, note: "Refunded at the provider" } as never)
    assert.deepEqual(await idsIn("failed"), [])
    assert.equal((await rowOf(id)).turn, null)
    assert.equal((await list.giftOrderDetail(id))?.attention, null)
  })
})

describe("who has an order", () => {
  it("is taken, then given on, then put back, and the deadline follows", async () => {
    const id = await newOrder("exception", { events: [{ status: "exception", at: ago(1) }] })
    assert.equal((await rowOf(id)).turn?.task, "take")

    assert.match((await owners.assignGiftOrder(id, { from: null, to: admin, by: admin }))!, /^Test User/)
    assert.equal((await rowOf(id)).turn?.task, "settle")
    assert.equal((await rowOf(id)).owner?.id, admin)
    assert.deepEqual(await idsIn("mine"), [id])
    assert.equal((await list.giftQueueCounts(admin)).mine, 1)
    assert.equal(await noticesTo(admin), 0, "they took it themselves")

    const second = await newUser()
    await owners.assignGiftOrder(id, { from: admin, to: second, by: admin })
    assert.equal(await noticesTo(second), 1)
    assert.deepEqual(await idsIn("mine"), [])
    await assert.rejects(owners.assignGiftOrder(id, { from: admin, to: null, by: admin }), /someone else changed/, "the page was out of date")

    await owners.assignGiftOrder(id, { from: second, to: null, by: second })
    const saved = await read(id)
    assert.equal(saved.assignedTo, undefined)
    assert.equal(saved.assignedAt, undefined)
  })

  it("is exactly one of the admins who take it at once", async () => {
    const id = await newOrder("exception")
    const admins = await Promise.all([newUser(), newUser(), newUser(), newUser()])
    const results = await Promise.allSettled(admins.map((a) => owners.assignGiftOrder(id, { from: null, to: a, by: a })))
    const won = admins.filter((_, i) => results[i].status === "fulfilled")
    assert.equal(won.length, 1)
    assert.equal((await read(id)).assignedTo?.toString(), won[0])
  })

  it("can only be an active admin, on a paid order that isn't finished", async () => {
    const id = await newOrder("accepted")
    for (const to of [await newUser({ role: "customer" }), await newUser({ status: "disabled" })]) {
      await assert.rejects(owners.assignGiftOrder(id, { from: null, to, by: admin }), /active account/)
    }
    const finished = [await newOrder("delivered"), await newOrder("cancelled", { paymentStatus: "refunded" }), await newOrder(undefined, { paymentStatus: "awaiting_payment" })]
    for (const done of finished) await assert.rejects(owners.assignGiftOrder(done, { from: null, to: admin, by: admin }), /finished/)
    await owners.assignGiftOrder(await newOrder("cancelled", { refundStatus: "refund_failed" }), { from: null, to: admin, by: admin })
  })

  it("doesn't count once their account is disabled: the order has to be taken again", async () => {
    const id = await newOrder("exception")
    const owner = await newUser()
    await owners.assignGiftOrder(id, { from: null, to: owner, by: owner })
    await M.User.updateOne({ _id: owner }, { $set: { status: "disabled" } })
    const row = await rowOf(id)
    assert.equal(row.owner?.active, false)
    assert.equal(row.turn?.task, "take")
    assert.equal((await list.giftOrderDetail(id))?.turn?.task, "take")
  })

  it("stands when telling them fails, and they're told later unless it moved on", async () => {
    const [kept, moved, owner] = [await newOrder("exception"), await newOrder("exception"), await newUser()]
    const failing = mock.method(M.Notification, "create", async () => {
      throw new Error("notifications are down")
    })
    try {
      for (const id of [kept, moved]) await owners.assignGiftOrder(id, { from: null, to: owner, by: admin })
    } finally {
      failing.mock.restore()
    }
    assert.equal((await read(kept)).assignedTo?.toString(), owner)
    assert.equal(await noticesTo(owner), 0)
    await owners.assignGiftOrder(moved, { from: owner, to: null, by: admin })
    for (const id of [kept, moved]) {
      const event = (await M.OutboxEvent.findOne({ "aggregate.id": id, type: "gift_order.assigned" }).lean())!
      assert.equal(await outbox.processOutboxEvent(event._id, { now: new Date(Date.now() + 2 * HOUR) }), "done")
    }
    assert.equal(await noticesTo(owner), 1, "only for the order that's still theirs")
  })
})
