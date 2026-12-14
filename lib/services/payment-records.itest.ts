/**
 * Payment attempts and provider events against a real (in-memory) MongoDB: what is
 * recorded before and after the provider answers, and how a crash at each point is
 * finished. Run with `npm run test:integration`.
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
let records: typeof import("./payment-records")
let card: Provider
let realCharge: Provider["charge"]
let realRefund: Provider["refund"]

let server: MongoMemoryServer
let arben: string
let mom: string
let familyWallet: string
let floraProduct: string

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  records = await import("./payment-records")
  card = (await import("../payments")).paymentProvider()
  realCharge = card.charge
  realRefund = card.refund
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("payment-records-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  familyWallet = (await M.Wallet.findOne({ kind: "family", owner: a._id }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  floraProduct = (await M.Product.findOne({ vendor: flora._id }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  card.charge = realCharge
  card.refund = realRefund
})

const inTwoDays = () => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + 2)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
const gift = () => ({ productId: floraProduct, quantity: 1, recipientId: mom, deliveryDate: inTwoDays() })
const attemptsFor = (subjectId: Types.ObjectId) => M.PaymentAttempt.find({ subjectId }).sort({ createdAt: 1 }).lean()
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)

describe("payment attempts", () => {
  it("a card charge is recorded before the provider is called, with a key the provider receives", async () => {
    let attemptsWhenCalled = -1
    let sentKey = ""
    card.charge = async (input) => {
      attemptsWhenCalled = await M.PaymentAttempt.countDocuments({ idempotencyKey: input.idempotencyKey, status: "pending" })
      sentKey = input.idempotencyKey
      return realCharge(input)
    }
    const order = await orders.placeGiftOrder(arben, gift())

    assert.equal(attemptsWhenCalled, 1, "the pending attempt existed before the call")
    const [attempt] = await attemptsFor(order._id)
    assert.equal(attempt.idempotencyKey, sentKey)
    assert.match(attempt.idempotencyKey, /^pa_[0-9a-f]{32}$/)
    assert.equal(attempt.status, "succeeded")
    assert.equal(attempt.method, "card")
    assert.equal(attempt.amountCents, order.totalCents)
    assert.ok(attempt.completedAt)
    const tx = (await M.Transaction.findOne({ attempt: attempt._id }).lean())!
    assert.equal(tx.status, "succeeded")
    assert.equal(tx.providerReference, attempt.providerReference)
  })

  it("a declined card leaves a failed attempt and a failed ledger entry", async () => {
    card.charge = async () => ({ ok: false, reason: "Card expired" })
    const order = await orders.placeGiftOrder(arben, gift())
    const [attempt] = await attemptsFor(order._id)
    assert.equal(attempt.status, "failed")
    assert.equal(attempt.failureReason, "Card expired")
    const tx = (await M.Transaction.findOne({ attempt: attempt._id }).lean())!
    assert.equal(tx.status, "failed")
    assert.equal(tx.failureReason, "Card expired")
  })

  it("every attempt gets its own key", async () => {
    const one = await orders.placeGiftOrder(arben, gift())
    const two = await orders.placeGiftOrder(arben, gift())
    const [a] = await attemptsFor(one._id)
    const [b] = await attemptsFor(two._id)
    assert.notEqual(a.idempotencyKey, b.idempotencyKey)
  })

  it("a wallet payment is an attempt too, answered by the wallet ledger", async () => {
    const order = await orders.placeGiftOrder(arben, gift(), { source: { type: "wallet", walletId: familyWallet } })
    const [attempt] = await attemptsFor(order._id)
    assert.equal(attempt.method, "wallet")
    assert.equal(attempt.provider, "wallet")
    assert.equal(attempt.wallet?.toString(), familyWallet)
    assert.equal(attempt.status, "succeeded")
    assert.ok(await M.WalletEntry.exists({ _id: attempt.providerReference }))
  })

  it("a refund is its own attempt, pointing at the charge it reverses", async () => {
    let refundKey = ""
    card.refund = async (input) => {
      refundKey = input.idempotencyKey
      return realRefund(input)
    }
    const order = await orders.placeGiftOrder(arben, gift())
    await orders.updateGiftOrder({ id: arben, role: "customer" }, order._id.toString(), "cancelled")

    const [chargeAttempt, refundAttempt] = await attemptsFor(order._id)
    assert.equal(refundAttempt.type, "refund")
    assert.equal(refundAttempt.refundOf?.toString(), chargeAttempt._id.toString())
    assert.equal(refundAttempt.idempotencyKey, refundKey)
    assert.equal(refundAttempt.status, "succeeded")
    assert.equal(refundAttempt.amountCents, order.totalCents)
    assert.ok(await M.Transaction.exists({ attempt: refundAttempt._id, type: "refund", status: "succeeded" }))
  })
})

describe("settling payment attempts", () => {
  it("a provider call that never answers stays pending, then is flagged once for support", async () => {
    card.charge = async () => {
      throw new Error("connection reset")
    }
    await assert.rejects(orders.placeGiftOrder(arben, gift()), /connection reset/)
    const attempt = (await M.PaymentAttempt.findOne({ status: "pending" }).lean())!
    assert.equal(await M.Transaction.countDocuments({ attempt: attempt._id }), 0)

    assert.equal((await records.settlePaymentAttempts()).unknown, 0, "too recent to judge")
    assert.equal((await records.settlePaymentAttempts(later(16))).unknown, 1)
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "unknown")
    assert.equal(await M.Notification.countDocuments({ title: `Check payment ${attempt.subjectReference}` }), 1)
    assert.equal((await records.settlePaymentAttempts(later(30))).unknown, 0, "alerted once")
  })

  it("an answer stored just before a crash is written to the ledger once, even by two jobs at once", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    const [attempt] = await attemptsFor(order._id)
    await M.Transaction.deleteOne({ attempt: attempt._id }) // the crash: answer stored, ledger write lost

    await Promise.all([records.settlePaymentAttempts(), records.settlePaymentAttempts()])
    const ledger = await M.Transaction.find({ attempt: attempt._id }).lean()
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].status, "succeeded")
    assert.equal(ledger[0].providerReference, attempt.providerReference)
    assert.equal((await records.settlePaymentAttempts()).recorded, 0)
  })
})

describe("late answers and alerts", () => {
  it("an answer arriving after the attempt was marked unknown still settles it, and the ledger agrees", async () => {
    let answer!: () => void
    card.charge = (input) =>
      new Promise((resolve) => {
        answer = () => resolve(realCharge(input))
      })
    const placing = orders.placeGiftOrder(arben, gift())
    let attempt = null
    while (!attempt) attempt = await M.PaymentAttempt.findOne({ status: "pending" }).lean()
    await records.settlePaymentAttempts(later(16))
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "unknown")

    answer()
    await placing
    const settled = (await M.PaymentAttempt.findById(attempt._id).lean())!
    assert.equal(settled.status, "succeeded")
    const tx = (await M.Transaction.findOne({ attempt: attempt._id }).lean())!
    assert.equal(tx.status, "succeeded")
    assert.equal(tx.providerReference, settled.providerReference)
  })

  it("an alert that failed to send is retried on the next run, then sent only once", async () => {
    const attempt = await M.PaymentAttempt.create({
      type: "charge",
      customer: arben,
      subjectKind: "gift",
      subjectId: new Types.ObjectId(),
      subjectReference: "GF-ALERT01",
      description: "Flowers",
      amountCents: 1000,
      method: "card",
      provider: "test",
      idempotencyKey: "pa_alert_retry",
      createdAt: later(-20),
    })
    const create = M.Notification.create.bind(M.Notification)
    M.Notification.create = (async () => {
      throw new Error("database unavailable")
    }) as unknown as typeof M.Notification.create
    try {
      await assert.rejects(records.settlePaymentAttempts(), /database unavailable/)
    } finally {
      M.Notification.create = create
    }
    assert.equal((await M.PaymentAttempt.findById(attempt._id).lean())!.status, "unknown")

    await records.settlePaymentAttempts()
    await records.settlePaymentAttempts()
    assert.equal(await M.Notification.countDocuments({ title: "Check payment GF-ALERT01" }), 1)
    assert.ok((await M.PaymentAttempt.findById(attempt._id).lean())!.alertedAt)
  })
})

describe("provider events", () => {
  const event = (eventId: string, signatureVerified = true) => ({
    provider: "test",
    eventId,
    type: "charge.succeeded",
    providerReference: "test_ch_abc",
    payload: { id: eventId, object: "event" },
    signatureVerified,
  })

  it("stores an event once; a redelivery is recognised as a duplicate", async () => {
    const first = await records.recordProviderEvent(event("evt_1"))
    const again = await records.recordProviderEvent(event("evt_1"))
    assert.equal(first.duplicate, false)
    assert.equal(first.event.status, "received")
    assert.equal(again.duplicate, true)
    assert.equal(again.event._id.toString(), first.event._id.toString())
    assert.equal(await M.ProviderEvent.countDocuments({ eventId: "evt_1" }), 1)
  })

  it("the same event id from another provider is a different event", async () => {
    await records.recordProviderEvent(event("evt_2"))
    const other = await records.recordProviderEvent({ ...event("evt_2"), provider: "other" })
    assert.equal(other.duplicate, false)
  })

  it("keeps an unverified event for audit but never queues it for handling", async () => {
    const { event: stored } = await records.recordProviderEvent(event("evt_forged", false))
    assert.equal(stored.status, "ignored")
    assert.equal(stored.lastError, "Signature not verified")
  })

  it("matches a provider reference back to the attempt that produced it", async () => {
    const order = await orders.placeGiftOrder(arben, gift())
    const [attempt] = await attemptsFor(order._id)
    const found = await records.attemptForProviderReference("test", attempt.providerReference!)
    assert.equal(found?._id.toString(), attempt._id.toString())
  })
})
