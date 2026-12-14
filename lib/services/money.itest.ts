/**
 * Money and pricing against a real (in-memory) MongoDB. Roadmap task 12: every record
 * that holds money stores its currency, and nothing mixes currencies. Task 13: every
 * order is priced by lib/domain/pricing.ts, so the checkout quote is what is stored
 * and charged. Run with `npm run test:integration`.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { money } from "../domain/money"
import { FEE_POLICY, quoteBill, quoteBooking, quoteGift } from "../domain/pricing"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let wallet: typeof import("./wallet")
let server: MongoMemoryServer
let arben: string
let mom: string
let product: { id: string; priceCents: number }
let familyWallet: string

const inDays = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  wallet = await import("./wallet")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("money-tests"))
  await (await import("../seed")).seedDemoData()
  // The indexes production has (unique keys the services rely on), built before any test runs.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  const p = (await M.Product.findOne({ vendor: flora._id }).lean())!
  product = { id: p._id.toString(), priceCents: p.priceCents }
  familyWallet = (await M.Wallet.findOne({ kind: "family", owner: a._id }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

describe("currency is stored with every amount", () => {
  it("a gift order, its charge and its refund all record EUR, and the totals add up", async () => {
    const order = await orders.placeGiftOrder(arben, { productId: product.id, quantity: 3, recipientId: mom, deliveryDate: inDays(2), message: undefined })
    assert.equal(order.currency, "EUR")
    assert.equal(order.subtotalCents, product.priceCents * 3)
    assert.equal(order.totalCents, order.subtotalCents + order.feeCents)
    await orders.updateGiftOrder({ id: arben, role: "customer" }, order._id.toString(), "cancelled")
    const ledger = await M.Transaction.find({ subjectId: order._id }).lean()
    assert.deepEqual(ledger.map((t) => [t.type, t.amountCents, t.currency]).sort(), [
      ["charge", order.totalCents, "EUR"],
      ["refund", order.totalCents, "EUR"],
    ])
  })

  it("a bill and a booking record EUR", async () => {
    const bill = await orders.payBill(arben, { recipientId: mom, provider: "kesco", accountNumber: "1029384756", period: undefined, amount: 4020 })
    assert.equal(bill.currency, "EUR")
    // 2.5% of €40.20 is €1.005: rounded half-up to €1.01 with integer maths.
    assert.equal(bill.feeCents, 101)
    const offering = (await M.Offering.findOne({ active: true }).lean())!
    const pastrim = (await M.Vendor.findById(offering.vendor).lean())!
    const recipient = (await M.Recipient.findOne({ owner: arben, city: { $in: pastrim.serviceCities } }).lean())!
    const booking = await orders.requestBooking(arben, { offeringId: offering._id.toString(), recipientId: recipient._id.toString(), date: inDays(5), timeSlot: "10:00–12:00", notes: undefined })
    assert.equal(booking.currency, "EUR")
  })

  it("wallet top-ups and payments record EUR on the entry", async () => {
    await wallet.topUp(arben, familyWallet, money(2500))
    const entry = (await M.WalletEntry.findOne({ wallet: familyWallet, type: "top_up" }).sort({ createdAt: -1 }).lean())!
    assert.equal(entry.currency, "EUR")
    assert.equal(entry.amountCents, 2500)
  })
})

describe("the checkout quote is what is stored and charged", () => {
  const charged = async (subjectId: Types.ObjectId) => (await M.Transaction.findOne({ subjectId, type: "charge" }).lean())!.amountCents
  const expectedRule = { version: FEE_POLICY.version, basisPoints: 250, minimumCents: 99, maximumCents: 999 }

  it("gift orders, across quantities", async () => {
    for (const quantity of [1, 2, 7, 20]) {
      // The same call the gift checkout form makes.
      const shown = quoteGift({ name: "x", unitPrice: money(product.priceCents) }, quantity)
      const order = await orders.placeGiftOrder(arben, { productId: product.id, quantity, recipientId: mom, deliveryDate: inDays(2), message: undefined })
      assert.deepEqual([order.subtotalCents, order.feeCents, order.totalCents], [shown.subtotal.amount, shown.fee.amount, shown.total.amount], `quantity ${quantity}`)
      assert.equal(await charged(order._id), shown.total.amount)
      assert.deepEqual(order.feeRule, expectedRule)
    }
  })

  it("bills, at the fee minimum, in between and at the maximum", async () => {
    for (const amount of [500, 4020, 80_000]) {
      const shown = quoteBill(money(amount))
      const bill = await orders.payBill(arben, { recipientId: mom, provider: "kesco", accountNumber: "1029384756", period: undefined, amount })
      assert.deepEqual([bill.amountCents, bill.feeCents, bill.totalCents], [shown.subtotal.amount, shown.fee.amount, shown.total.amount], `amount ${amount}`)
      assert.equal(await charged(bill._id), shown.total.amount)
      assert.deepEqual(bill.feeRule, expectedRule)
    }
  })

  it("bookings", async () => {
    const offering = (await M.Offering.findOne({ active: true }).lean())!
    const vendor = (await M.Vendor.findById(offering.vendor).lean())!
    const recipient = (await M.Recipient.findOne({ owner: arben, city: { $in: vendor.serviceCities } }).lean())!
    const shown = quoteBooking({ title: offering.title, price: money(offering.priceCents) })
    const booking = await orders.requestBooking(arben, { offeringId: offering._id.toString(), recipientId: recipient._id.toString(), date: inDays(9), timeSlot: "14:00–16:00", notes: undefined })
    assert.deepEqual([booking.priceCents, booking.feeCents, booking.totalCents], [shown.subtotal.amount, shown.fee.amount, shown.total.amount])
    assert.equal(await charged(booking._id), shown.total.amount)
    assert.deepEqual(booking.feeRule, expectedRule)
  })

  it("refuses a quantity above the per-order maximum before anything is charged", async () => {
    const before = await M.Transaction.countDocuments()
    await assert.rejects(orders.placeGiftOrder(arben, { productId: product.id, quantity: 21, recipientId: mom, deliveryDate: inDays(2), message: undefined }))
    assert.equal(await M.Transaction.countDocuments(), before)
  })
})

describe("records written before currencies were stored", () => {
  it("are treated as EUR: a refund of an old charge still works", async () => {
    const order = await orders.placeGiftOrder(arben, { productId: product.id, quantity: 1, recipientId: mom, deliveryDate: inDays(2), message: undefined })
    // Simulate pre-migration data: strip the currency straight from the collections.
    await M.Transaction.collection.updateMany({ subjectId: order._id }, { $unset: { currency: "" } })
    await M.GiftOrder.collection.updateOne({ _id: order._id }, { $unset: { currency: "" } })
    await orders.updateGiftOrder({ id: arben, role: "customer" }, order._id.toString(), "cancelled")
    const refund = (await M.Transaction.findOne({ subjectId: order._id, type: "refund" }).lean())!
    assert.equal(refund.amountCents, order.totalCents)
    assert.equal(refund.currency, "EUR")
  })

  it("a wallet without a stored currency can still be spent from", async () => {
    await M.Wallet.collection.updateOne({ _id: new Types.ObjectId(familyWallet) }, { $unset: { currency: "" } })
    const result = await wallet.debitWallet(familyWallet, arben, money(100), { kind: "gift", id: new Types.ObjectId(), description: "Legacy wallet" })
    assert.equal(result.ok, true)
  })
})

describe("currencies never mix", () => {
  it("a wallet in another currency refuses a euro payment and keeps its balance", async () => {
    const w = await M.Wallet.create({ kind: "family", name: "Swiss savings", owner: arben, members: [{ user: arben }], balanceCents: 10_000 })
    // Only EUR is supported by the app, so write another currency straight to the collection.
    await M.Wallet.collection.updateOne({ _id: w._id }, { $set: { currency: "CHF" } })
    const result = await wallet.debitWallet(w._id, arben, money(500), { kind: "gift", id: new Types.ObjectId(), description: "x" })
    assert.deepEqual(result, { ok: false, reason: "This wallet holds CHF, not EUR" })
    assert.equal((await M.Wallet.collection.findOne({ _id: w._id }))!.balanceCents, 10_000)
    const credit = await wallet.creditWallet(w._id, arben, money(500), "bonus", "x")
    assert.equal(credit.ok, false)
    await assert.rejects(wallet.topUp(arben, w._id.toString(), money(500)), /holds CHF, not EUR/)
  })
})
