/**
 * Refunds against a real (in-memory) MongoDB, under concurrency and partial failure
 * (review finding DC-001). The invariant: a charge is never refunded more than once,
 * whoever asks, however often, and whatever stops part way. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { money } from "../domain/money"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

type Provider = import("../payments").PaymentProvider

let M: typeof import("../models")
let orders: typeof import("./orders")
let core: typeof import("./core")
let card: Provider
let realRefund: Provider["refund"]
let server: MongoMemoryServer
let arben: string
let mom: string
let product: string
let familyWallet: string
const restore: (() => void)[] = []

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  core = await import("./core")
  card = (await import("../payments")).paymentProvider()
  realRefund = card.refund
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("refund-reservation-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = a._id.toString()
  mom = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  product = (await M.Product.findOne({ vendor: flora._id }).lean())!._id.toString()
  familyWallet = (await M.Wallet.findOne({ kind: "family", owner: a._id }).lean())!._id.toString()
  await (await import("./wallet")).topUp(arben, familyWallet, money(100_000))
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  card.refund = realRefund
  for (const r of restore.splice(0)) r()
})

const daysAhead = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
const gift = () => ({ productId: product, quantity: 1, recipientId: mom, deliveryDate: daysAhead(4), message: undefined })
const paidGift = (wallet = false) => orders.placeGiftOrder(arben, gift(), wallet ? { source: { type: "wallet", walletId: familyWallet } } : {})
const balance = async () => (await M.Wallet.findById(familyWallet).lean())!.balanceCents

/** What the ledger says went back to the customer, and the charge it went back for. */
async function refunded(id: Types.ObjectId) {
  const rows = await M.Transaction.find({ subjectId: id, status: "succeeded" }).lean()
  return {
    charged: rows.find((t) => t.type === "charge")!.amountCents,
    refunded: rows.filter((t) => t.type === "refund").reduce((s, t) => s + t.amountCents, 0),
  }
}

/** Counts provider refund calls by idempotency key: the provider moves money once per key. */
function countProviderRefunds() {
  const keys: string[] = []
  card.refund = async (req) => {
    keys.push(req.idempotencyKey)
    return realRefund.call(card, req)
  }
  return keys
}

describe("concurrent refunds", () => {
  it("five refunds of one card payment at once: one refund attempt, one key sent to the provider, the charge back once", async () => {
    const order = await paidGift()
    const keys = countProviderRefunds()
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => core.refund("gift", order._id)))
    assert.ok(results.some((r) => r.status === "fulfilled" && r.value === "refunded"))
    assert.equal(await M.PaymentAttempt.countDocuments({ subjectId: order._id, type: "refund" }), 1)
    assert.equal(new Set(keys).size, 1, "every caller sent the same idempotency key")
    const { charged, refunded: back } = await refunded(order._id)
    assert.equal(back, charged)
  })

  it("five refunds of one wallet payment at once credit the wallet once", async () => {
    const order = await paidGift(true)
    const before = await balance()
    await Promise.allSettled(Array.from({ length: 5 }, () => core.refund("gift", order._id)))
    const { charged, refunded: back } = await refunded(order._id)
    assert.equal(back, charged)
    assert.equal(await balance(), before + charged)
    assert.equal(await M.WalletEntry.countDocuments({ subjectId: order._id, type: "refund" }), 1)
  })
})

describe("partial failure", () => {
  it("a declined refund gives its reservation back, and the next try refunds", async () => {
    const order = await paidGift()
    card.refund = async () => ({ ok: false, reason: "Provider unavailable" })
    await assert.rejects(core.refund("gift", order._id), /could not be processed/)
    const [failed] = await M.PaymentAttempt.find({ subjectId: order._id, type: "refund" }).lean()
    assert.equal(failed.status, "failed")
    assert.equal(failed.openRefundFor, undefined)

    card.refund = realRefund
    assert.equal(await core.refund("gift", order._id), "refunded")
    const { charged, refunded: back } = await refunded(order._id)
    assert.equal(back, charged)
  })

  it("a refund whose answer was lost in a crash is resumed with the same key, not sent as a new refund", async () => {
    const order = await paidGift()
    const keys = countProviderRefunds()
    const update = M.PaymentAttempt.findOneAndUpdate.bind(M.PaymentAttempt)
    M.PaymentAttempt.findOneAndUpdate = (() => {
      throw new Error("process stopped")
    }) as unknown as typeof M.PaymentAttempt.findOneAndUpdate
    restore.push(() => (M.PaymentAttempt.findOneAndUpdate = update))
    await assert.rejects(core.refund("gift", order._id), /process stopped/)
    restore.pop()!()

    assert.equal(await core.refund("gift", order._id), "refunded")
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1], "resumed with the same key")
    assert.equal(await M.PaymentAttempt.countDocuments({ subjectId: order._id, type: "refund" }), 1)
    const { charged, refunded: back } = await refunded(order._id)
    assert.equal(back, charged)
  })

  it("a refund from before reservations that's still open blocks a second one", async () => {
    const order = await paidGift()
    const charge = (await M.PaymentAttempt.findOne({ subjectId: order._id, type: "charge" }).lean())!
    await M.PaymentAttempt.create({
      type: "refund", customer: arben, subjectKind: "gift", subjectId: order._id, subjectReference: order.reference, description: "Refund: legacy",
      amountCents: charge.amountCents, currency: "EUR", method: "card", provider: charge.provider, idempotencyKey: `pay_${new Types.ObjectId()}`, status: "unknown",
    })
    await assert.rejects(core.refund("gift", order._id), /already being processed/)
  })
})

describe("ledger gaps", () => {
  it("a succeeded refund whose ledger row was lost in a crash is counted, not refunded again", async () => {
    const order = await paidGift()
    const charge = (await M.PaymentAttempt.findOne({ subjectId: order._id, type: "charge" }).lean())!
    // A refund from before reservations: answered, but the process stopped before the ledger write.
    await M.PaymentAttempt.create({
      type: "refund", customer: arben, subjectKind: "gift", subjectId: order._id, subjectReference: order.reference, description: "Refund: legacy",
      amountCents: charge.amountCents, currency: "EUR", method: "card", provider: charge.provider, idempotencyKey: `pay_${new Types.ObjectId()}`,
      status: "succeeded", providerReference: "test_re_legacy", completedAt: new Date(),
    })
    const keys = countProviderRefunds()
    assert.equal(await core.refund("gift", order._id), "refunded")
    assert.equal(keys.length, 0, "nothing sent to the provider")
    const { charged, refunded: back } = await refunded(order._id)
    assert.equal(back, charged)
  })
})

describe("ledger rows", () => {
  it("writing an attempt's ledger row again is a no-op, even where the unique index isn't built", async () => {
    const order = await paidGift()
    const charge = (await M.PaymentAttempt.findOne({ subjectId: order._id, type: "charge" }).lean())!
    await M.Transaction.collection.dropIndex("attempt_1")
    try {
      await core.recordAttemptInLedger(charge)
      assert.equal(await core.refund("gift", order._id), "refunded")
      assert.equal(await M.Transaction.countDocuments({ attempt: charge._id }), 1)
    } finally {
      // Should a row have been written twice, keep one so the index builds again for the tests after this one.
      const rows = await M.Transaction.find({ attempt: charge._id }).sort({ _id: 1 }).select("_id").lean()
      await M.Transaction.deleteMany({ _id: { $in: rows.slice(1).map((r) => r._id) } })
      await M.Transaction.syncIndexes()
    }
  })
})

describe("invariant", () => {
  it("over random bursts of refunds with random provider failures, a charge is refunded at most once, and fully once one succeeds", async () => {
    let seed = 7
    const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647)
    for (let round = 0; round < 12; round++) {
      const wallet = random() < 0.4
      const order = await paidGift(wallet)
      const failureRate = random() * 0.7
      card.refund = async (req) => (random() < failureRate ? { ok: false, reason: "Flaky provider" } : realRefund.call(card, req))
      for (let burst = 0; burst < 3; burst++) {
        await Promise.allSettled(Array.from({ length: 1 + Math.floor(random() * 5) }, () => core.refund("gift", order._id)))
      }
      const { charged, refunded: back } = await refunded(order._id)
      assert.ok(back <= charged, `round ${round}: refunded ${back} of ${charged}`)
      const succeeded = await M.PaymentAttempt.countDocuments({ subjectId: order._id, type: "refund", status: "succeeded" })
      assert.ok(succeeded <= 1, `round ${round}: ${succeeded} refunds succeeded`)
      if (succeeded) assert.equal(back, charged)
      assert.ok((await M.PaymentAttempt.countDocuments({ subjectId: order._id, type: "refund", status: { $in: ["pending", "unknown"] } })) === 0, "nothing left in flight")
    }
  })
})
