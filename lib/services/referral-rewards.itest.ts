/**
 * Referral rewards as one durable operation (review finding DC-004): earned once, both
 * credits posted exactly once whatever fails part way, and retried from the payment's
 * outbox event until both people are paid. Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { money } from "../domain/money"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let core: typeof import("./core")
let wallet: typeof import("./wallet")
let outbox: typeof import("./outbox")
let server: MongoMemoryServer
let arben: Types.ObjectId
const restore: (() => void)[] = []

before(async () => {
  M = await import("../models")
  core = await import("./core")
  wallet = await import("./wallet")
  outbox = await import("./outbox")
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("referral-reward-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

afterEach(() => {
  for (const r of restore.splice(0)) r()
})

const BONUS = () => wallet.REFERRAL_BONUS.amount
const invited = async (extra: Record<string, unknown> = {}) =>
  (await M.User.create({ firstName: "Lirie", lastName: "B", email: `invited-${new Types.ObjectId()}@demo.test`, passwordHash: "x", role: "customer", referredBy: arben, ...extra }))._id
const pay = (customer: Types.ObjectId) =>
  core.charge({ kind: "bill", id: new Types.ObjectId(), reference: `BL-${new Types.ObjectId().toString().slice(-6)}`, customer, description: "Electricity" }, money(1000))
const personalBalance = async (user: Types.ObjectId) => (await wallet.personalWallet(user)).balanceCents
const rewardEntries = (user: Types.ObjectId) => M.WalletEntry.countDocuments({ operation: { $in: [`referral_welcome_${user}`, `referral_thanks_${user}`] } })
const notices = (user: Types.ObjectId, half: "welcome" | "thanks") => M.Notification.countDocuments({ dedupeKey: `referral_${half}_${user}` })
const paymentEvent = async (customer: Types.ObjectId) => {
  const attempt = (await M.PaymentAttempt.findOne({ customer, type: "charge" }).sort({ createdAt: -1 }).lean())!
  return (await M.OutboxEvent.findOne({ "aggregate.id": String(attempt._id), type: "payment.succeeded" }).lean())!
}

/** Makes posting to one wallet fail, as a busy or unreachable database would. */
function breakWallet(walletId: Types.ObjectId) {
  const update = M.Wallet.updateOne.bind(M.Wallet)
  M.Wallet.updateOne = ((filter: { _id?: unknown }, ...rest: unknown[]) => {
    if (String(filter?._id) === String(walletId)) throw new Error("wallet unavailable")
    return (update as (...args: unknown[]) => unknown)(filter, ...rest)
  }) as unknown as typeof M.Wallet.updateOne
  const undo = () => (M.Wallet.updateOne = update)
  restore.push(undo)
  return undo
}

describe("referral rewards", () => {
  it("the first payment pays both people once, straight away, without waiting on the order's consumer", async () => {
    const newbie = await invited()
    const inviterBefore = await personalBalance(arben)
    await pay(newbie)

    assert.equal(await personalBalance(newbie), BONUS())
    assert.equal(await personalBalance(arben), inviterBefore + BONUS())
    assert.equal((await M.User.findById(newbie).lean())!.referralRewardStatus, "paid")
    assert.equal(await notices(newbie, "welcome"), 1)
    assert.equal(await notices(newbie, "thanks"), 1)
    // The order consumer of the same event is still waiting its 2 minutes: it held nothing up.
    const event = await paymentEvent(newbie)
    assert.equal(event.status, "pending")
    assert.deepEqual(event.consumed, ["wallet.reward-referral"])

    await pay(newbie)
    await outbox.runOutbox(new Date(Date.now() + 3 * 60_000))
    assert.equal(await personalBalance(newbie), BONUS(), "nothing more for later payments")
    assert.equal(await personalBalance(arben), inviterBefore + BONUS())
    assert.equal(await rewardEntries(newbie), 2)
  })

  it("a credit that fails doesn't fail the payment, and is retried until both people are paid, each once", async () => {
    const newbie = await invited()
    const inviterWallet = (await wallet.personalWallet(arben))._id
    const inviterBefore = await personalBalance(arben)
    const fix = breakWallet(inviterWallet)
    const result = await pay(newbie)
    assert.ok(result.ok, "the payment went through")

    assert.equal(await personalBalance(newbie), BONUS(), "the welcome half is posted")
    assert.equal(await personalBalance(arben), inviterBefore, "the thanks half isn't")
    assert.equal((await M.User.findById(newbie).lean())!.referralRewardStatus, "owed")
    const failed = await paymentEvent(newbie)
    assert.equal(failed.attempts, 1)
    assert.match(failed.lastError!, /wallet.reward-referral: wallet unavailable/)
    assert.equal(await notices(newbie, "thanks"), 0)

    fix()
    const retryAt = new Date(failed.nextAttemptAt.getTime() + 1000)
    await Promise.all([outbox.runOutbox(retryAt), outbox.runOutbox(retryAt)])
    assert.equal(await personalBalance(arben), inviterBefore + BONUS())
    assert.equal(await personalBalance(newbie), BONUS(), "the welcome half isn't posted again")
    assert.equal(await rewardEntries(newbie), 2)
    assert.equal(await notices(newbie, "welcome"), 1)
    assert.equal(await notices(newbie, "thanks"), 1)
    assert.equal((await M.User.findById(newbie).lean())!.referralRewardStatus, "paid")
  })

  it("five reward runs at once: one personal wallet, each credit and notice once", async () => {
    const newbie = await invited()
    const inviterBefore = await personalBalance(arben)
    await Promise.all(Array.from({ length: 5 }, () => wallet.rewardReferral(newbie)))
    assert.equal(await M.Wallet.countDocuments({ owner: newbie, kind: "personal" }), 1)
    assert.equal(await personalBalance(newbie), BONUS())
    assert.equal(await personalBalance(arben), inviterBefore + BONUS())
    assert.equal(await rewardEntries(newbie), 2)
    assert.equal(await notices(newbie, "welcome"), 1)
    assert.equal(await notices(newbie, "thanks"), 1)
  })

  it("a reward whose immediate run never happened is paid from the payment's event by the scheduled job", async () => {
    const newbie = await invited()
    // The process stops before checkout's own dispatch can claim the payment's event.
    const claim = M.OutboxEvent.findOneAndUpdate.bind(M.OutboxEvent)
    M.OutboxEvent.findOneAndUpdate = (() => {
      throw new Error("process stopped")
    }) as unknown as typeof M.OutboxEvent.findOneAndUpdate
    restore.push(() => (M.OutboxEvent.findOneAndUpdate = claim))
    await pay(newbie)
    restore.pop()!()
    assert.equal(await personalBalance(newbie), 0)

    await outbox.runOutbox()
    assert.equal(await personalBalance(newbie), BONUS())
    assert.equal((await M.User.findById(newbie).lean())!.referralRewardStatus, "paid")
  })

  it("a reward earned before rewards were tracked is never paid again", async () => {
    const newbie = await invited({ referralRewardedAt: new Date(Date.now() - 864e5) })
    const inviterBefore = await personalBalance(arben)
    await pay(newbie)
    assert.equal(await personalBalance(newbie), 0)
    assert.equal(await personalBalance(arben), inviterBefore)
    assert.equal(await rewardEntries(newbie), 0)
  })
})
