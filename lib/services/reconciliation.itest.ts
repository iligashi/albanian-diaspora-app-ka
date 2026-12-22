/**
 * The order and ledger cross-checks against a real (in-memory) MongoDB. Each test
 * places a real order, then breaks it the way a crash or a bad hand edit would, and
 * checks the job finds it, tells support once, and changes nothing.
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
let recon: typeof import("./reconciliation")
let validation: typeof import("../validation")
let card: import("../payments").PaymentProvider

let server: MongoMemoryServer
let arben: string
let mom: string
let floraProduct: string

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  recon = await import("./reconciliation")
  validation = await import("../validation")
  card = (await import("../payments")).paymentProvider()
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("reconciliation-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  floraProduct = (await M.Product.findOne({ vendor: flora._id }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

const inTwoDays = () => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + 2)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
/** Past the grace period, so orders placed in the test count. */
const later = () => new Date(Date.now() + 2 * 60 * 60_000)
const placeGift = async () => {
  const order = await orders.placeGiftOrder(arben, { productId: floraProduct, quantity: 1, recipientId: mom, deliveryDate: inTwoDays() })
  return new Types.ObjectId(order._id.toString())
}
const problemsOf = async (id: Types.ObjectId, now = later()) =>
  (await recon.findReconciliationProblems(now)).filter((f) => f.id === id.toString()).map((f) => f.problem)
const chargeOf = (id: Types.ObjectId) => M.Transaction.findOne({ subjectId: id, type: "charge", status: "succeeded" })

describe("order and ledger reconciliation", () => {
  it("the demo data and a freshly placed order agree with the ledger", async () => {
    const id = await placeGift()
    assert.deepEqual(await problemsOf(id), [])
    assert.deepEqual(await recon.findReconciliationProblems(later()), [])
  })

  it("an order still inside the grace period isn't reported, however it looks", async () => {
    const id = await placeGift()
    await M.Transaction.deleteMany({ subjectId: id })
    assert.deepEqual(await problemsOf(id, new Date()), [])
    assert.deepEqual(await problemsOf(id), ["paid_without_charge"])
  })

  it("paid with no successful charge: a failed charge doesn't count", async () => {
    const id = await placeGift()
    await M.Transaction.updateMany({ subjectId: id }, { $set: { status: "failed" } })
    assert.deepEqual(await problemsOf(id), ["paid_without_charge"])
  })

  it("charged, but the order never moved on from payment", async () => {
    const id = await placeGift()
    await M.GiftOrder.updateOne({ _id: id }, { $set: { paymentStatus: "awaiting_payment" }, $unset: { fulfilmentStatus: 1 } })
    assert.deepEqual(await problemsOf(id), ["charge_without_paid"])
  })

  it("charged twice, or charged a different amount", async () => {
    const twice = await placeGift()
    const charge = (await chargeOf(twice).lean())!
    const { _id, attempt, ...copy } = charge
    void _id
    void attempt
    await M.Transaction.create(copy)
    assert.deepEqual(await problemsOf(twice), ["charged_twice"])

    const wrong = await placeGift()
    await M.Transaction.updateOne({ subjectId: wrong, type: "charge" }, { $inc: { amountCents: -100 } })
    assert.deepEqual(await problemsOf(wrong), ["amount_mismatch"])
  })

  it("a refund marked done that never reached the ledger", async () => {
    const id = await placeGift()
    await M.GiftOrder.updateOne({ _id: id }, { $set: { paymentStatus: "refunded", fulfilmentStatus: "cancelled", refundStatus: "refund_completed" } })
    assert.deepEqual(await problemsOf(id), ["refund_without_ledger"])
  })

  it("a paid gift that was never sent to the shop", async () => {
    const id = await placeGift()
    await M.GiftOrder.updateOne({ _id: id }, { $unset: { fulfilmentStatus: 1 } })
    assert.deepEqual(await problemsOf(id), ["paid_not_fulfilling"])
  })

  it("the scheduled step tells each admin once per problem, links the order, and changes nothing", async () => {
    const id = await placeGift()
    await M.GiftOrder.updateOne({ _id: id }, { $unset: { fulfilmentStatus: 1 } })
    const before = await M.GiftOrder.findById(id).lean()
    const ledgerBefore = await M.Transaction.countDocuments({})

    const first = await recon.reconcileOrders(later())
    assert.ok(first.problems >= 1)
    assert.ok((first.paid_not_fulfilling ?? 0) >= 1)
    await recon.reconcileOrders(later())

    const admins = await M.User.countDocuments({ role: "admin", status: "active" })
    const reference = before!.reference
    const notices = await M.Notification.find({ title: `Paid but never sent to the shop: ${reference}` }).lean()
    assert.equal(notices.length, admins)
    assert.ok(notices.every((n) => n.href === `/admin/orders/${id}`))

    assert.deepEqual(await M.GiftOrder.findById(id).lean(), before)
    assert.equal(await M.Transaction.countDocuments({}), ledgerBefore)
  })

  it("a booking or a bill that's paid with no charge is caught too", async () => {
    const booking = (await M.Booking.findOne({ status: { $nin: ["awaiting_payment", "payment_failed"] } }).lean())!
    const bill = (await M.Bill.findOne({ status: { $in: ["paid", "settled"] } }).lean())!
    await M.Transaction.deleteMany({ subjectId: { $in: [booking._id, bill._id] } })
    const old = new Date(Date.now() + 2 * 60 * 60_000)
    const found = await recon.findReconciliationProblems(old)
    assert.ok(found.some((f) => f.id === booking._id.toString() && f.kind === "booking" && f.problem === "paid_without_charge" && f.href === `/admin/bookings/${booking._id}`))
    assert.ok(found.some((f) => f.id === bill._id.toString() && f.kind === "bill" && f.problem === "paid_without_charge" && f.href === (bill.status === "paid" ? "/admin/bills" : "/admin/bills?view=history")))
  })
})

describe("a client can't forge a paid order", () => {
  it("payment fields sent with the checkout form are dropped, and only the provider's answer sets the status", async () => {
    const form = new FormData()
    form.set("productId", floraProduct)
    form.set("quantity", "1")
    form.set("recipientId", mom)
    form.set("deliveryDate", inTwoDays().toISOString().slice(0, 10))
    form.set("idempotencyKey", randomUUID())
    for (const [key, value] of Object.entries({ paymentStatus: "paid", status: "paid", fulfilmentStatus: "delivered", totalCents: "1", refundStatus: "refund_completed" })) form.set(key, value)
    // What parseForm (lib/actions.ts) does with a submitted form: every field goes to the schema, which keeps only its own.
    const input = validation.giftOrderSchema.parse(Object.fromEntries(form))
    for (const key of ["paymentStatus", "status", "fulfilmentStatus", "totalCents", "refundStatus"]) assert.equal(key in input, false, key)

    const realCharge = card.charge
    card.charge = async () => ({ ok: false, reason: "Card declined" })
    try {
      const order = await orders.placeGiftOrder(arben, input, { idempotencyKey: input.idempotencyKey })
      const stored = (await M.GiftOrder.findById(order._id).lean())!
      assert.equal(stored.paymentStatus, "payment_failed")
      assert.equal(stored.fulfilmentStatus, undefined)
      assert.ok(stored.totalCents > 1)
      assert.equal(await M.Transaction.countDocuments({ subjectId: order._id, status: "succeeded" }), 0)
    } finally {
      card.charge = realCharge
    }
  })
})
