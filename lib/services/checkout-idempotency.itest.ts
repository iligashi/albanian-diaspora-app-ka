/**
 * Checkout idempotency keys against a real (in-memory) MongoDB: a resubmitted checkout,
 * sequential or at the same moment, places one order and charges once; reusing a key
 * for a different request is refused. Run with `npm run test:integration`.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import mongoose, { type Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

type Provider = import("../payments").PaymentProvider

let M: typeof import("../models")
let orders: typeof import("./orders")
let card: Provider
let realCharge: Provider["charge"]

let server: MongoMemoryServer
let arben: string
let besa: string
let mom: string
let floraProduct: string
let offeringId: string

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  card = (await import("../payments")).paymentProvider()
  realCharge = card.charge
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("checkout-idempotency-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  besa = (await M.User.findOne({ email: "besa@demo.test" }).lean())!._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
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
const gift = (quantity = 1) => ({ productId: floraProduct, quantity, recipientId: mom, deliveryDate: daysAhead(2), message: undefined })
const bill = () => ({ recipientId: mom, provider: "kesco" as const, accountNumber: "1029384756", period: undefined, amount: 2350 })
const newKey = () => randomUUID()
const charges = (subjectId: Types.ObjectId) => M.PaymentAttempt.countDocuments({ subjectId, type: "charge" })

describe("checkout idempotency keys", () => {
  it("a resubmitted gift checkout returns the first order and charges once", async () => {
    const key = newKey()
    const first = await orders.placeGiftOrder(arben, gift(), { idempotencyKey: key })
    const again = await orders.placeGiftOrder(arben, gift(), { idempotencyKey: key })
    assert.equal(again._id.toString(), first._id.toString())
    assert.ok(orders.isReplay(again))
    assert.ok(!orders.isReplay(first))
    assert.equal(await M.GiftOrder.countDocuments({ idempotencyKey: key }), 1)
    assert.equal(await charges(first._id), 1)
  })

  it("two submissions of one checkout at the same moment place one order and charge once", async () => {
    const key = newKey()
    let calls = 0
    card.charge = async (input) => {
      calls++
      // Slow enough that the second submission arrives while the first is still paying.
      await new Promise((r) => setTimeout(r, 50))
      return realCharge(input)
    }
    const placed = await Promise.all(Array.from({ length: 5 }, () => orders.placeGiftOrder(arben, gift(), { idempotencyKey: key })))
    assert.equal(new Set(placed.map((o) => o._id.toString())).size, 1)
    assert.equal(placed.filter((o) => !orders.isReplay(o)).length, 1)
    assert.equal(await M.GiftOrder.countDocuments({ idempotencyKey: key }), 1)
    assert.equal(calls, 1)
  })

  it("reusing a key for a different request is refused, and nothing is charged", async () => {
    const key = newKey()
    const first = await orders.placeGiftOrder(arben, gift(1), { idempotencyKey: key })
    await assert.rejects(orders.placeGiftOrder(arben, gift(2), { idempotencyKey: key }), /already used for a different order/)
    await assert.rejects(orders.placeGiftOrder(arben, gift(1), { idempotencyKey: key, source: { type: "wallet", walletId: first._id.toString() } }), /already used for a different order/)
    assert.equal(await M.GiftOrder.countDocuments({ idempotencyKey: key }), 1)
    assert.equal(await charges(first._id), 1)
  })

  it("a failed payment is returned as it was, not retried under the same key", async () => {
    const key = newKey()
    card.charge = async () => ({ ok: false, reason: "Card expired" })
    const first = await orders.payBill(arben, bill(), { idempotencyKey: key })
    assert.equal(first.status, "payment_failed")
    card.charge = realCharge
    const again = await orders.payBill(arben, bill(), { idempotencyKey: key })
    assert.equal(again._id.toString(), first._id.toString())
    assert.equal(again.status, "payment_failed")
    assert.equal(await charges(first._id), 1)
  })

  it("a different key is a different checkout, and places a second order", async () => {
    const a = await orders.payBill(arben, bill(), { idempotencyKey: newKey() })
    const b = await orders.payBill(arben, bill(), { idempotencyKey: newKey() })
    assert.notEqual(a._id.toString(), b._id.toString())
  })

  it("keys belong to one customer: another customer's key doesn't return their order", async () => {
    const key = newKey()
    const mine = await orders.payBill(arben, bill(), { idempotencyKey: key })
    const besaRecipient = (await M.Recipient.create({ owner: besa, fullName: "Hana Berisha", relationship: "parent", city: "Prishtinë", addressLine: "Rr. Agim Ramadani 4" }))._id.toString()
    const theirs = await orders.payBill(besa, { ...bill(), recipientId: besaRecipient }, { idempotencyKey: key })
    assert.notEqual(theirs._id.toString(), mine._id.toString())
    assert.ok(!orders.isReplay(theirs))
  })

  it("a resubmitted booking returns the first booking, rather than reporting its own slot as taken", async () => {
    const key = newKey()
    const input = { offeringId, recipientId: mom, date: daysAhead(9), timeSlot: "14:00–16:00" as const, notes: undefined }
    const placed = await Promise.all([1, 2, 3].map(() => orders.requestBooking(arben, input, { idempotencyKey: key })))
    assert.equal(new Set(placed.map((b) => b._id.toString())).size, 1)
    assert.equal(await charges(placed[0]._id), 1)
    const again = await orders.requestBooking(arben, input, { idempotencyKey: key })
    assert.equal(again._id.toString(), placed[0]._id.toString())
  })

  it("a plan for a checkout is made once, and a retry makes the one an earlier try didn't", async () => {
    const plans = await import("./plans")
    const key = newKey()
    const plan = { kind: "bill" as const, title: "KESCO for Shqipe", recipientId: mom, interval: "monthly" as const, payWith: "card", firstOccurrence: new Date(), bill: { provider: "kesco", accountNumber: "1029384756", amountCents: 2350 }, checkoutKey: key }
    const made = await Promise.all([1, 2, 3].map(() => plans.createPlan(arben, plan)))
    assert.equal(new Set(made.map((p) => p._id.toString())).size, 1)
    assert.equal(await M.Plan.countDocuments({ checkoutKey: key }), 1)
    assert.equal((await plans.createPlan(arben, plan))._id.toString(), made[0]._id.toString())
  })

  it("a voice note is attached once, whichever try gets there first", async () => {
    const media = await import("./media")
    const order = await orders.placeGiftOrder(arben, gift(), { idempotencyKey: newKey() })
    const voice = (await media.readUpload(new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0])], "note.webm"), "voice"))!
    const attached = await Promise.all([1, 2, 3].map(() => media.attachVoiceNote(arben, order._id, voice)))
    const kept = attached.filter(Boolean)
    assert.equal(kept.length, 1)
    assert.equal((await M.GiftOrder.findById(order._id).lean())!.voiceNote?.toString(), kept[0]!._id.toString())
    assert.equal(await M.Media.countDocuments({ subjectId: order._id }), 1)
  })

  it("orders without a key (plans, older callers) are placed as before", async () => {
    const a = await orders.payBill(arben, bill())
    const b = await orders.payBill(arben, bill())
    assert.notEqual(a._id.toString(), b._id.toString())
    assert.equal((await M.Bill.findById(a._id).lean())!.idempotencyKey, undefined)
  })
})

describe("how many orders an account can place in an hour", () => {
  beforeEach(async () => {
    await M.RateLimit.deleteMany({})
  })
  /** Uses up all but `left` of the hour's orders. */
  const useUp = async (customer: string, left: number) => {
    const { rateLimit } = await import("../rate-limit")
    for (let i = 0; i < orders.ORDERS_PER_HOUR - left; i++) await rateLimit(`order:${customer}`, orders.ORDERS_PER_HOUR, 60 * 60_000)
  }

  it("gifts, bills and bookings count together; one over places nothing and charges nothing", async () => {
    await useUp(arben, 2)
    const key = newKey()
    const placed = await orders.placeGiftOrder(arben, gift(), { idempotencyKey: key })
    await orders.payBill(arben, bill(), { idempotencyKey: newKey() })
    const attempts = await M.PaymentAttempt.countDocuments()
    const booking = { offeringId, recipientId: mom, date: daysAhead(9), timeSlot: "08:00–10:00" as const, notes: undefined }
    for (const refused of [
      () => orders.placeGiftOrder(arben, gift(), { idempotencyKey: newKey() }),
      () => orders.payBill(arben, bill(), { idempotencyKey: newKey() }),
      () => orders.requestBooking(arben, booking, { idempotencyKey: newKey() }),
    ])
      await assert.rejects(refused(), /placed a lot of orders/)
    assert.equal(await M.PaymentAttempt.countDocuments(), attempts)

    // A resubmitted checkout still gets its order back, and a plan's own order isn't held up.
    assert.equal((await orders.placeGiftOrder(arben, gift(), { idempotencyKey: key }))._id.toString(), placed._id.toString())
    assert.equal((await orders.payBill(arben, bill(), { planId: new mongoose.Types.ObjectId() })).status, "paid")
  })

  it("mistakes in the form don't use it up", async () => {
    await useUp(arben, 1)
    for (let i = 0; i < 3; i++) await assert.rejects(orders.placeGiftOrder(arben, { ...gift(), recipientId: new mongoose.Types.ObjectId().toString() }), /saved family members/)
    await assert.doesNotReject(orders.placeGiftOrder(arben, gift(), { idempotencyKey: newKey() }))
  })
})
