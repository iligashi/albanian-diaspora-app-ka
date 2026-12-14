/**
 * Wallet payments and refunds as financial operations with one durable identity: the
 * payment attempt's idempotency key, carried by the wallet entry that posts it. A crash
 * on either side of the wallet write is recovered from the ledger, never by moving the
 * money again. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { money } from "../domain/money"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let core: typeof import("./core")
let records: typeof import("./payment-records")
let outbox: typeof import("./outbox")
let server: MongoMemoryServer
let arben: string
let mom: string
let product: string
let familyWallet: string

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  core = await import("./core")
  records = await import("./payment-records")
  outbox = await import("./outbox")
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("wallet-operation-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  product = (await M.Product.findOne({ vendor: flora._id }).lean())!._id.toString()
  familyWallet = (await M.Wallet.findOne({ kind: "family", owner: a._id }).lean())!._id.toString()
  await (await import("./wallet")).topUp(arben, familyWallet, money(50_000))
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

let restore: (() => void)[] = []
afterEach(() => {
  for (const r of restore) r()
  restore = []
})

/** Makes storing a payment attempt's answer fail, as if the process stopped right after the wallet write. */
function crashBeforeAnswerIsStored() {
  const original = M.PaymentAttempt.findOneAndUpdate.bind(M.PaymentAttempt)
  M.PaymentAttempt.findOneAndUpdate = (() => {
    throw new Error("process stopped")
  }) as unknown as typeof M.PaymentAttempt.findOneAndUpdate
  restore.push(() => (M.PaymentAttempt.findOneAndUpdate = original))
}

const daysAhead = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
const gift = () => ({ productId: product, quantity: 1, recipientId: mom, deliveryDate: daysAhead(3), message: undefined })
const byWallet = { source: { type: "wallet" as const, walletId: "" } }
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)
const balance = async () => (await M.Wallet.findById(familyWallet).lean())!.balanceCents
const ledgerTotal = async () => (await M.WalletEntry.find({ wallet: familyWallet }).lean()).reduce((sum, e) => sum + e.amountCents, 0)
const latestOrder = async () => (await M.GiftOrder.findOne({ customer: arben }).sort({ createdAt: -1 }).lean())!
const attemptsOf = (subjectId: Types.ObjectId, type: "charge" | "refund") => M.PaymentAttempt.find({ subjectId, type }).lean()

describe("wallet payments", () => {
  before(() => (byWallet.source.walletId = familyWallet))

  it("the wallet entry carries the payment attempt's key", async () => {
    const order = await orders.placeGiftOrder(arben, gift(), byWallet)
    const [attempt] = await attemptsOf(order._id, "charge")
    const entry = (await M.WalletEntry.findOne({ operation: attempt.idempotencyKey }).lean())!
    assert.equal(entry.providerReference ?? entry._id.toString(), attempt.providerReference)
    assert.equal(entry.amountCents, -attempt.amountCents)
  })

  it("posting the same operation twice at once moves the money once", async () => {
    const before = await balance()
    const attempt = (
      await M.PaymentAttempt.create({
        type: "charge", customer: arben, subjectKind: "gift", subjectId: new Types.ObjectId(), subjectReference: "GF-TWICE", description: "Twice",
        amountCents: 1234, currency: "EUR", method: "wallet", provider: "wallet", wallet: familyWallet, idempotencyKey: `pay_${new Types.ObjectId()}`,
      })
    ).toObject()
    const [a, b] = await Promise.all([core.postWalletAttempt(attempt), core.postWalletAttempt(attempt)])
    assert.ok(a.ok && b.ok)
    assert.equal(a.providerReference, b.providerReference)
    assert.equal(await M.WalletEntry.countDocuments({ operation: attempt.idempotencyKey }), 1)
    assert.equal(await balance(), before - 1234)
    assert.equal(await balance(), await ledgerTotal())
  })

  it("a crash after the wallet was debited is settled from the ledger, and the order moves on", async () => {
    const before = await balance()
    crashBeforeAnswerIsStored()
    await assert.rejects(orders.placeGiftOrder(arben, gift(), byWallet), /process stopped/)
    restore.pop()!()
    const order = await latestOrder()
    const [attempt] = await attemptsOf(order._id, "charge")
    assert.equal(attempt.status, "pending")
    assert.equal(await balance(), before - attempt.amountCents)

    // Not before checkout could have finished by itself.
    await records.settlePaymentAttempts(later(5))
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "pending")

    await Promise.all([records.settlePaymentAttempts(later(16)), records.settlePaymentAttempts(later(16))])
    const settled = (await M.PaymentAttempt.findById(attempt._id).lean())!
    assert.equal(settled.status, "succeeded")
    assert.equal(settled.providerReference, (await M.WalletEntry.findOne({ operation: attempt.idempotencyKey }).lean())!._id.toString())
    assert.equal(await M.Transaction.countDocuments({ attempt: attempt._id }), 1)
    assert.equal(await balance(), before - attempt.amountCents, "debited once")
    assert.equal(await balance(), await ledgerTotal())

    await outbox.runOutbox(later(20))
    assert.equal((await M.GiftOrder.findById(order._id).lean())!.paymentStatus, "paid")
  })

  it("a crash between the wallet's commit and its ledger row still counts as paid, never failed", async () => {
    const order = await orders.placeGiftOrder(arben, gift(), byWallet)
    const [attempt] = await attemptsOf(order._id, "charge")
    // As if the process stopped after the balance moved but before the entry row was written.
    await M.WalletEntry.deleteOne({ operation: attempt.idempotencyKey })
    await M.PaymentAttempt.updateOne({ _id: attempt._id }, { $set: { status: "pending" }, $unset: { providerReference: 1, completedAt: 1 } })
    await M.Transaction.deleteOne({ attempt: attempt._id })
    const before = await balance()

    await records.settleWalletAttempts(later(16))
    const settled = (await M.PaymentAttempt.findById(attempt._id).lean())!
    assert.equal(settled.status, "succeeded")
    assert.equal(await M.WalletEntry.countDocuments({ operation: attempt.idempotencyKey }), 1, "the row is restored")
    assert.equal(await balance(), before, "not debited again")
    assert.equal(await balance(), await ledgerTotal())
  })

  it("a payment whose process stopped before the wallet was debited fails, and nothing is taken", async () => {
    const before = await balance()
    const attempt = await M.PaymentAttempt.create({
      type: "charge", customer: arben, subjectKind: "gift", subjectId: new Types.ObjectId(), subjectReference: "GF-NEVER", description: "Never posted",
      amountCents: 999, currency: "EUR", method: "wallet", provider: "wallet", wallet: familyWallet, idempotencyKey: `pay_${new Types.ObjectId()}`,
    })
    await records.settleWalletAttempts(later(16))
    const settled = (await M.PaymentAttempt.findById(attempt._id).lean())!
    assert.equal(settled.status, "failed")
    assert.equal(await balance(), before)
    assert.equal(await M.Notification.countDocuments({ title: "Check payment GF-NEVER" }), 0, "no person needed")
  })
})

describe("wallet refunds", () => {
  it("a crash after the refund was credited is settled from the ledger; asking again refunds nothing more", async () => {
    const order = await orders.placeGiftOrder(arben, gift(), byWallet)
    const paid = await balance()
    crashBeforeAnswerIsStored()
    await assert.rejects(core.refund("gift", order._id), /process stopped/)
    restore.pop()!()
    const [attempt] = await attemptsOf(order._id, "refund")
    assert.equal(attempt.status, "pending")
    assert.equal(await balance(), paid + attempt.amountCents)

    await records.settlePaymentAttempts(later(16))
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "succeeded")
    assert.equal(await core.refund("gift", order._id), "refunded")
    assert.equal(await balance(), paid + attempt.amountCents, "credited once")
    assert.equal(await balance(), await ledgerTotal())
  })

  it("a refund whose process stopped before the credit is posted by the scheduled job, once", async () => {
    const order = await orders.placeGiftOrder(arben, gift(), byWallet)
    const [charge] = await attemptsOf(order._id, "charge")
    const paid = await balance()
    const attempt = await M.PaymentAttempt.create({
      type: "refund", customer: arben, subjectKind: "gift", subjectId: order._id, subjectReference: order.reference, description: `Refund: ${charge.description}`,
      amountCents: charge.amountCents, currency: "EUR", method: "wallet", provider: "wallet", wallet: familyWallet, idempotencyKey: `pay_${new Types.ObjectId()}`, refundOf: charge._id,
    })
    await Promise.all([records.settleWalletAttempts(later(16)), records.settleWalletAttempts(later(16))])
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "succeeded")
    assert.equal(await balance(), paid + charge.amountCents)
    assert.equal(await M.WalletEntry.countDocuments({ operation: attempt.idempotencyKey }), 1)
  })

  it("an entry posted before entries were keyed is still found, not posted again", async () => {
    const order = await orders.placeGiftOrder(arben, gift(), byWallet)
    const [charge] = await attemptsOf(order._id, "charge")
    await M.WalletEntry.updateOne({ operation: charge.idempotencyKey }, { $unset: { operation: 1 } })
    await M.PaymentAttempt.updateOne({ _id: charge._id }, { $set: { status: "unknown" }, $unset: { providerReference: 1 } })
    await M.Transaction.deleteOne({ attempt: charge._id })
    const legacy = (await M.WalletEntry.findOne({ wallet: familyWallet, subjectId: order._id }).lean())!
    const before = await balance()
    await records.settleWalletAttempts(later(16))
    const settled = (await M.PaymentAttempt.findById(charge._id).lean())!
    assert.equal(settled.status, "succeeded")
    assert.equal(settled.providerReference, legacy._id.toString())
    assert.equal(await balance(), before, "not debited again")
    assert.equal(await M.WalletEntry.countDocuments({ subjectId: order._id }), 1)
  })
})
