/**
 * The admin problems page's service against a real (in-memory) MongoDB: what it lists,
 * marking a problem handled, and sending a stuck gift to the shop.
 * Run with `npm run test:integration`.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let problems: typeof import("./problems")

let server: MongoMemoryServer
let arben: string
let admin: string
let mom: string
let floraProduct: string
let floraUser: Types.ObjectId

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  problems = await import("./problems")
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("problems-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  admin = (await M.User.findOne({ role: "admin" }).lean())!._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  floraUser = flora.user as Types.ObjectId
  floraProduct = (await M.Product.findOne({ vendor: flora._id }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

const later = () => new Date(Date.now() + 2 * 60 * 60_000)
/** A placed gift, paid, whose delivery never started: what a crash between the two would leave. */
async function stuckGift() {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + 2)
  d.setUTCHours(12, 0, 0, 0)
  const order = await orders.placeGiftOrder(arben, { productId: floraProduct, quantity: 1, recipientId: mom, deliveryDate: d })
  await M.GiftOrder.updateOne({ _id: order._id }, { $unset: { fulfilmentStatus: 1 } })
  return order._id.toString()
}
const keysOf = async () => (await problems.openProblems(later())).problems.map((p) => p.key)

describe("admin problems", () => {
  it("lists each kind of problem, with what to do and where to go", async () => {
    const gift = await stuckGift()
    const attempt = await M.PaymentAttempt.create({
      type: "charge", customer: arben, subjectKind: "gift", subjectId: new Types.ObjectId(gift), subjectReference: "GF-PROB01",
      description: "Flowers", amountCents: 3599, method: "card", provider: "test", idempotencyKey: `pa_${randomUUID()}`, status: "unknown",
    })
    const event = await M.ProviderEvent.create({ provider: "test", eventId: `evt_${randomUUID()}`, type: "charge.failed", payload: {}, signatureVerified: true, status: "needs_review", lastError: "Provider says failed; we recorded succeeded" })
    const outbox = await M.OutboxEvent.create({ _id: randomUUID(), type: "gift_order.paid", version: 1, occurredAt: new Date(), producer: "orders", aggregate: { type: "gift_order", id: gift }, correlationId: randomUUID(), data: { reference: "GF-PROB02" }, status: "failed", lastError: "boom" })

    const { problems: found } = await problems.openProblems(later())
    const byKey = new Map(found.map((p) => [p.key, p]))
    const ledger = byKey.get(`reconcile:paid_not_fulfilling:gift:${gift}`)!
    assert.equal(ledger.category, "ledger")
    assert.equal(ledger.href, `/admin/orders/${gift}`)
    assert.deepEqual(ledger.repair, { kind: "send_gift_to_shop", orderId: gift })
    const payment = byKey.get(`payment:${attempt._id}`)!
    assert.equal(payment.category, "payment")
    assert.ok(payment.details.some((d) => d.includes(attempt.idempotencyKey)))
    assert.equal(byKey.get(`provider-event:${event._id}`)!.category, "provider_event")
    const task = byKey.get(`outbox:${outbox._id}`)!
    assert.equal(task.reference, "GF-PROB02")
    assert.equal(task.href, `/admin/orders/${gift}`)
    for (const p of found) assert.ok(p.action.length > 20, p.key)
  })

  it("a booking's problems link to its admin page", async () => {
    const booking = (await M.Booking.findOne().lean())!._id
    const attempt = await M.PaymentAttempt.create({
      type: "charge", customer: arben, subjectKind: "booking", subjectId: booking, subjectReference: "BK-PROB01",
      description: "Cleaning", amountCents: 3599, method: "card", provider: "test", idempotencyKey: `pa_${randomUUID()}`, status: "unknown",
    })
    const outbox = await M.OutboxEvent.create({ _id: randomUUID(), type: "booking.requested", version: 1, occurredAt: new Date(), producer: "orders", aggregate: { type: "booking", id: booking.toString() }, correlationId: randomUUID(), data: {}, status: "failed", lastError: "boom" })
    const { problems: found } = await problems.openProblems(later())
    for (const key of [`payment:${attempt._id}`, `outbox:${outbox._id}`]) assert.equal(found.find((p) => p.key === key)?.href, `/admin/bookings/${booking}`, key)
  })

  it("marking a problem handled takes it off the list, keeps who and why, and only once", async () => {
    const attempt = await M.PaymentAttempt.create({
      type: "charge", customer: arben, subjectKind: "gift", subjectId: new Types.ObjectId(), subjectReference: "GF-PROB03",
      description: "Flowers", amountCents: 1000, method: "card", provider: "test", idempotencyKey: `pa_${randomUUID()}`, status: "unknown",
    })
    const key = `payment:${attempt._id}`
    await assert.rejects(problems.resolveProblem(key, " ", admin), /Say how you dealt with it/)
    await problems.resolveProblem(key, "Provider says it never charged.", admin)
    assert.equal((await keysOf()).includes(key), false)
    await assert.rejects(problems.resolveProblem(key, "Again", admin), /no longer open/)
    const [latest] = await problems.handledProblems(1)
    assert.equal(latest.key, key)
    assert.equal(latest.note, "Provider says it never charged.")
    assert.equal(latest.title, "Charge with no answer")
    assert.equal(latest.reference, "GF-PROB03")
    assert.ok(latest.byName)
    // Nothing else changed: the attempt is still unknown.
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "unknown")
  })

  it("an unknown key can't be marked handled", async () => {
    await assert.rejects(problems.resolveProblem(`payment:${new Types.ObjectId()}`, "Made up", admin), /no longer open/)
  })

  it("sending a stuck gift to the shop starts delivery, records who and why, tells the shop, and works once", async () => {
    const gift = await stuckGift()
    await problems.sendGiftToShop(gift, "Checked the charge with the provider.", admin)
    const order = (await M.GiftOrder.findById(gift).lean())!
    assert.equal(order.fulfilmentStatus, "pending_acceptance")
    assert.equal(order.paymentStatus, "paid")
    const last = order.events.at(-1)!
    assert.equal(last.status, "pending_acceptance")
    assert.equal(last.actor, "admin")
    assert.equal(String(last.by), admin)
    assert.equal(last.note, "Checked the charge with the provider.")
    assert.ok(last.correlationId)
    assert.equal(await M.Notification.countDocuments({ user: floraUser, dedupeKey: `send-to-shop:${gift}` }), 1)
    assert.equal((await keysOf()).includes(`reconcile:paid_not_fulfilling:gift:${gift}`), false)
    await assert.rejects(problems.sendGiftToShop(gift, "Again", admin), /isn't waiting/)
  })

  it("won't send an unpaid gift to the shop, or one without a note", async () => {
    const gift = await stuckGift()
    await assert.rejects(problems.sendGiftToShop(gift, "", admin), /Say why/)
    await M.GiftOrder.updateOne({ _id: gift }, { $set: { paymentStatus: "payment_failed" } })
    await assert.rejects(problems.sendGiftToShop(gift, "Trying", admin), /isn't waiting/)
    assert.equal((await M.GiftOrder.findById(gift).lean())!.fulfilmentStatus, undefined)
  })
})
