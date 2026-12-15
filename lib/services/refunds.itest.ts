/**
 * Refunds as a process of their own (task 25), against a real (in-memory) MongoDB.
 * The order change that ends an order opens its refund in the same update; it's tried
 * at once, retried by the outbox worker, fails after MAX_REFUND_TRIES with one notice to
 * the customer and one alert per admin, and support retries it with a reason. Whoever
 * tries, and however often, the money moves once and every notice goes out once.
 * Run with `npm run test:integration`.
 */
import { after, afterEach, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { type Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { gate } from "./test-gates"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

type Provider = import("../payments").PaymentProvider

let M: typeof import("../models")
let W: typeof import("../domain/workflow")
let orders: typeof import("./orders")
let adminService: typeof import("./admin")
let adminOrders: typeof import("./admin-orders")
let refunds: typeof import("./refunds")
let outbox: typeof import("./outbox")
let backfill: typeof import("./refund-backfill")
let card: Provider
let realRefund: Provider["refund"]
let server: MongoMemoryServer
let customer: { id: string; role: "customer" }
let florist: { id: string; role: "vendor" }
let provider: { id: string; role: "vendor" }
let admin: { id: string; role: "admin" }
let admins: number
let product: string
let mom: string
let offering: string

before(async () => {
  M = await import("../models")
  W = await import("../domain/workflow")
  orders = await import("./orders")
  adminService = await import("./admin")
  adminOrders = await import("./admin-orders")
  refunds = await import("./refunds")
  outbox = await import("./outbox")
  backfill = await import("./refund-backfill")
  card = (await import("../payments")).paymentProvider()
  realRefund = card.refund
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("refund-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  customer = { id: arben._id.toString(), role: "customer" }
  mom = (await M.Recipient.findOne({ owner: arben._id, city: "Prishtinë" }).lean())!._id.toString()
  const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  florist = { id: flora.user.toString(), role: "vendor" }
  product = (await M.Product.findOne({ vendor: flora._id, active: true }).lean())!._id.toString()
  const services = await M.Vendor.find({ kind: "services", status: "approved", serviceCities: "Prishtinë" }).lean()
  const offered = (await M.Offering.findOne({ active: true, vendor: { $in: services.map((v) => v._id) } }).lean())!
  offering = offered._id.toString()
  provider = { id: services.find((v) => v._id.equals(offered.vendor))!.user.toString(), role: "vendor" }
  admin = { id: (await M.User.findOne({ role: "admin" }).lean())!._id.toString(), role: "admin" }
  admins = await M.User.countDocuments({ role: "admin", status: "active" })
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

/** Idempotency keys of the refunds asked of the card provider, in order. */
const asked: string[] = []

afterEach(() => {
  card.refund = realRefund
  asked.length = 0
})

/** How the card provider answers refunds from now on. */
function refundsAre(answer: "ok" | "refused" | "unreachable") {
  card.refund = async (req) => {
    asked.push(req.idempotencyKey)
    if (answer === "refused") return { ok: false, reason: "Card account closed" }
    if (answer === "unreachable") throw new Error("Provider timed out")
    return realRefund.call(card, req)
  }
}

const daysAhead = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
let slot = 0
const placeGift = () => orders.placeGiftOrder(customer.id, { productId: product, quantity: 1, recipientId: mom, deliveryDate: daysAhead(3), message: undefined })
const placeBooking = () =>
  orders.requestBooking(customer.id, { offeringId: offering, recipientId: mom, date: daysAhead(10 + slot++), timeSlot: "10:00–12:00", notes: undefined })
const payBill = () => orders.payBill(customer.id, { recipientId: mom, provider: "kesco", accountNumber: "1029384756", period: undefined, amount: 2350 })
const gift = async (id: Types.ObjectId) => (await M.GiftOrder.findById(id).lean())!

/** The scheduled job, `minutes` from now: late enough for any backoff so far. */
const scheduledRun = (minutes: number) => outbox.runOutbox(new Date(Date.now() + minutes * 60_000))

/** The request a refund is on (the change that opened it, or support's latest retry), which keys its notices. */
function requestOf(order: { events: Array<{ machine?: string | null; status: string; correlationId?: string | null }> }) {
  return order.events.findLast((e) => e.machine === "refund" && e.status === "refund_pending")!.correlationId!
}
const notices = (dedupeKey: string | RegExp) => M.Notification.countDocuments({ dedupeKey })
const succeededRefunds = (id: Types.ObjectId) => M.Transaction.countDocuments({ subjectId: id, type: "refund", status: "succeeded" })
const refundEvent = (id: Types.ObjectId, aggregate = "gift_order") => M.OutboxEvent.findOne({ type: `${aggregate}.refund_pending`, "aggregate.id": id.toString() }).lean()

/** Cancels a paid gift order while the provider refuses refunds, then lets the scheduled job use up its tries. */
async function failedRefund() {
  const order = await placeGift()
  refundsAre("refused")
  await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
  for (let run = 1; run < W.MAX_REFUND_TRIES; run++) await scheduledRun(60 * run)
  const failed = await gift(order._id)
  assert.equal(failed.refundStatus, "refund_failed")
  return failed
}

describe("the change that ends an order opens its refund", () => {
  it("opens it in the same update, tries it at once, and completes it: the money moves once, the customer is told once", async () => {
    const order = await placeGift()
    const cancelled = await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    assert.equal(cancelled.refundStatus, "refund_completed")
    assert.equal(cancelled.paymentStatus, "refunded")
    assert.equal(cancelled.refundTries, 0)
    assert.equal(await succeededRefunds(order._id), 1)
    assert.equal(await notices(`refund-completed:${order._id}`), 1)
    assert.equal((await refundEvent(order._id))?.status, "done")

    // The scheduled job finds nothing left to do, and repeats no notice.
    await scheduledRun(60)
    assert.equal(await succeededRefunds(order._id), 1)
    assert.equal(await notices(`refund-completed:${order._id}`), 1)
  })

  it("opens nothing for a change that doesn't refund", async () => {
    const order = await placeGift()
    const accepted = await orders.updateGiftOrder(florist, order._id.toString(), "accepted")
    assert.equal(accepted.refundStatus, undefined)
    assert.equal(await refundEvent(order._id), null)
  })
})

describe("a failed try is retried", () => {
  it("a refused refund stays pending and counted, the customer isn't told it's refunded, and a later try completes it", async () => {
    const order = await placeGift()
    refundsAre("refused")
    const rejected = await orders.updateGiftOrder(florist, order._id.toString(), "rejected", "Peonies are out of season")
    assert.equal(rejected.refundStatus, "refund_pending")
    assert.equal(rejected.refundTries, 1)
    assert.match(rejected.refundError ?? "", /could not be processed/)
    assert.equal(rejected.paymentStatus, "paid")
    // The rejection still reaches the customer with its reason; the refund isn't claimed.
    assert.ok(await M.Notification.exists({ user: customer.id, body: /You'll be refunded in full\. Reason: Peonies are out of season/ }))
    assert.equal(await notices(`refund-completed:${order._id}`), 0)
    const listed = (await adminOrders.findGiftOrders({ view: "attention" })).orders.find((o) => o.reference === order.reference)
    assert.equal(listed?.attention, "refund_pending")
    const event = (await refundEvent(order._id))!
    assert.equal(event.status, "pending")
    assert.equal(event.attempts, 1)

    refundsAre("ok")
    await scheduledRun(60)
    const after = await gift(order._id)
    assert.equal(after.refundStatus, "refund_completed")
    assert.equal(after.paymentStatus, "refunded")
    assert.equal(await succeededRefunds(order._id), 1)
    assert.equal(await notices(`refund-completed:${order._id}`), 1)
    assert.equal((await refundEvent(order._id))?.status, "done")
  })

  it("a try that got no answer is asked again with the same idempotency key", async () => {
    const order = await placeGift()
    refundsAre("unreachable")
    const cancelled = await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")
    assert.equal(cancelled.refundStatus, "refund_pending")
    assert.equal(await M.PaymentAttempt.countDocuments({ subjectId: order._id, type: "refund", status: "pending" }), 1)

    refundsAre("ok")
    await scheduledRun(60)
    assert.equal((await gift(order._id)).refundStatus, "refund_completed")
    // One attempt, asked twice with its own key.
    const attempt = (await M.PaymentAttempt.findOne({ subjectId: order._id, type: "refund" }).lean())!
    assert.equal(attempt.status, "succeeded")
    assert.deepEqual(asked, [attempt.idempotencyKey, attempt.idempotencyKey])
    assert.equal(await succeededRefunds(order._id), 1)
  })
})

describe("when the tries run out", () => {
  it("fails when its tries run out: the customer is told it's delayed, each admin is alerted, once each, and nothing tries again", async () => {
    const failed = await failedRefund()
    const request = requestOf(failed)
    assert.equal(failed.refundTries, W.MAX_REFUND_TRIES)
    assert.equal(failed.paymentStatus, "paid")
    assert.equal(asked.length, W.MAX_REFUND_TRIES)
    assert.equal(await notices(`refund-delayed:${request}`), 1)
    assert.equal(await notices(new RegExp(`^refund-failed:${request}:`)), admins)
    assert.equal(await notices(`refund-completed:${failed._id}`), 0)
    assert.equal((await refundEvent(failed._id))?.status, "done")

    // Support may have refunded the customer another way: nothing retries a failed refund by itself.
    await scheduledRun(600)
    await refunds.tryRefund("gift", failed._id)
    assert.equal(asked.length, W.MAX_REFUND_TRIES)
    assert.equal(await notices(`refund-delayed:${request}`), 1)
    assert.equal(await notices(new RegExp(`^refund-failed:${request}:`)), admins)

    const listed = (await adminOrders.findGiftOrders({ view: "attention" })).orders.find((o) => o.reference === failed.reference)
    assert.equal(listed?.attention, "refund_failed")
    const open = (await refunds.openRefunds()).find((r) => r.reference === failed.reference)
    assert.deepEqual([open?.kind, open?.status, open?.tries], ["gift", "refund_failed", W.MAX_REFUND_TRIES])
    assert.match(open?.error ?? "", /could not be processed/)
  })
})

describe("support retries a failed refund", () => {
  it("must say why; the retry gets fresh tries, completes, and the customer is told once", async () => {
    const failed = await failedRefund()
    const id = failed._id.toString()
    await assert.rejects(refunds.retryRefund(admin.id, "gift", id, ""), { name: "TransitionError", code: "reason_required" })

    refundsAre("ok")
    const tried = await refunds.retryRefund(admin.id, "gift", id, "Customer updated their card")
    assert.equal(tried.status, "refund_completed")
    const after = await gift(failed._id)
    assert.equal(after.paymentStatus, "refunded")
    assert.equal(after.refundTries, 0)
    const retry = after.events.find((e) => e.machine === "refund" && e.actor === "admin")!
    assert.deepEqual([retry.from, retry.status, retry.by?.toString(), retry.note], ["refund_failed", "refund_pending", admin.id, "Customer updated their card"])
    assert.equal(await succeededRefunds(failed._id), 1)
    assert.equal(await notices(`refund-completed:${id}`), 1)

    // Completed is final.
    await assert.rejects(refunds.retryRefund(admin.id, "gift", id, "Once more"), { name: "TransitionError", code: "not_allowed" })
    assert.ok(!(await refunds.openRefunds()).some((r) => r.id === id))
  })

  it("a retry that fails again alerts support again, as a new request", async () => {
    const failed = await failedRefund()
    const first = requestOf(failed)
    const tried = await refunds.retryRefund(admin.id, "gift", failed._id.toString(), "Provider says it's fixed")
    assert.equal(tried.status, "refund_pending")
    for (let run = 1; run < W.MAX_REFUND_TRIES; run++) await scheduledRun(1_000 + 60 * run)
    const again = await gift(failed._id)
    assert.equal(again.refundStatus, "refund_failed")
    const second = requestOf(again)
    assert.notEqual(second, first)
    assert.equal(await notices(new RegExp(`^refund-failed:${first}:`)), admins)
    assert.equal(await notices(new RegExp(`^refund-failed:${second}:`)), admins)
    assert.equal(await notices(`refund-delayed:${second}`), 1)
    assert.equal(await succeededRefunds(failed._id), 0)
  })

  it("can't retry an order that owes no refund", async () => {
    const order = await placeGift()
    await assert.rejects(refunds.retryRefund(admin.id, "gift", order._id.toString(), "No reason at all"), /doesn't owe a refund/)
  })
})

describe("bookings and bills refund the same way", () => {
  it("a declined booking keeps its reason for the customer and completes its refund", async () => {
    const booking = await placeBooking()
    const declined = await orders.updateBooking(provider, booking._id.toString(), "declined", "Fully booked that week")
    assert.equal(declined.refundStatus, "refund_completed")
    assert.ok(await M.Notification.exists({ user: customer.id, body: /Reason: Fully booked that week/ }))
    assert.equal(await succeededRefunds(booking._id), 1)
    assert.equal(await notices(`refund-completed:${booking._id}`), 1)
  })

  it("a refunded bill is refunded at once on paper, and the refund completes when the money is back", async () => {
    const bill = await payBill()
    refundsAre("refused")
    const refunded = await adminService.refundBill(bill._id.toString(), "Provider rejected the account number", admin.id)
    assert.equal(refunded.status, "refunded")
    assert.equal(refunded.refundStatus, "refund_pending")
    refundsAre("ok")
    await scheduledRun(60)
    assert.equal((await M.Bill.findById(bill._id).lean())!.refundStatus, "refund_completed")
    assert.equal(await succeededRefunds(bill._id), 1)
    assert.equal(await notices(`refund-completed:${bill._id}`), 1)
  })
})

describe("tries at the same time", () => {
  it("support and the scheduled job trying at once refund once and tell the customer once", async () => {
    const order = await placeGift()
    refundsAre("refused")
    await orders.updateGiftOrder(customer, order._id.toString(), "cancelled")

    // Both get as far as the provider before either hears back.
    asked.length = 0
    const release = gate()
    let entered = 0
    const bothIn = gate()
    card.refund = async (req) => {
      asked.push(req.idempotencyKey)
      if (++entered === 2) bothIn.open()
      await release.passed
      return realRefund.call(card, req)
    }
    const tries = Promise.all([refunds.tryRefund("gift", order._id), scheduledRun(60)])
    await bothIn.passed
    release.open()
    await tries

    const after = await gift(order._id)
    assert.equal(after.refundStatus, "refund_completed")
    assert.equal(after.paymentStatus, "refunded")
    // One refund attempt, asked twice with its own key: the provider moves the money once.
    assert.equal(asked.length, 2)
    assert.equal(new Set(asked).size, 1)
    assert.equal(await succeededRefunds(order._id), 1)
    assert.equal(await notices(`refund-completed:${order._id}`), 1)
    assert.equal(after.events.filter((e) => e.status === "refund_completed").length, 1)
  })
})

describe("orders from before refunds were tracked (npm run backfill:refunds)", () => {
  it("marks refunds already made completed and money still owed failed, for support; moves no money; runs once", async () => {
    // As they were before task 25: ended, no refund status.
    const done = await placeGift()
    await orders.updateGiftOrder(customer, done._id.toString(), "cancelled")
    const owed = await placeGift()
    refundsAre("refused")
    await orders.updateGiftOrder(customer, owed._id.toString(), "cancelled")
    const unset = { $unset: { refundStatus: "", refundTries: "", refundError: "" } }
    await M.GiftOrder.updateOne({ _id: done._id }, { ...unset, $set: { paymentStatus: "paid" } })
    await M.GiftOrder.updateOne({ _id: owed._id }, unset)
    const askedBefore = asked.length

    const dryRun = await backfill.backfillRefunds({ apply: false })
    assert.equal((await gift(done._id)).refundStatus, undefined)
    const gifts = dryRun.find((r) => r.model === "GiftOrder")!
    assert.ok(gifts.completed.includes(done.reference) && gifts.owed.includes(owed.reference))

    await backfill.backfillRefunds({ apply: true })
    const completed = await gift(done._id)
    assert.deepEqual([completed.refundStatus, completed.paymentStatus], ["refund_completed", "refunded"])
    const stillOwed = await gift(owed._id)
    assert.deepEqual([stillOwed.refundStatus, stillOwed.paymentStatus, stillOwed.refundError], ["refund_failed", "paid", backfill.OWED_BEFORE])
    assert.equal(asked.length, askedBefore)

    // Again: nothing left without a status, so nothing changes.
    const rerun = (await backfill.backfillRefunds({ apply: true })).find((r) => r.model === "GiftOrder")!
    assert.ok(!rerun.completed.includes(done.reference) && !rerun.owed.includes(owed.reference))
    // Support can now retry the one still owed.
    refundsAre("ok")
    assert.equal((await refunds.retryRefund(admin.id, "gift", owed._id.toString(), "Owed from before task 25")).status, "refund_completed")
    assert.equal(await succeededRefunds(owed._id), 1)
  })
})
