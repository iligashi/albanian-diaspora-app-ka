/**
 * Every notice the scheduled job (app/api/cron/daily/route.ts) sends goes out once, against
 * a real (in-memory) MongoDB: when two runs overlap, and when a run stops after sending a
 * notice but before recording that it did, so the next run tries again. Each admin counts
 * separately, so there are two. Run with `npm run test:integration`.
 */
import { randomBytes } from "node:crypto"
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { gate, pairQueries, stallFirstQueryWhere } from "./test-gates"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let outbox: typeof import("./outbox")
let wallet: typeof import("./wallet")
let holds: typeof import("./booking-holds")
let escalations: typeof import("./escalations")
let reminders: typeof import("./reminders")
let server: MongoMemoryServer
let arben: string
let admins: Types.ObjectId[]

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  outbox = await import("./outbox")
  wallet = await import("./wallet")
  holds = await import("./booking-holds")
  escalations = await import("./escalations")
  reminders = await import("./reminders")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("cron-notices-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id.toString()
  await M.User.create({ firstName: "Second", lastName: "Admin", email: "second-admin@demo.test", passwordHash: randomBytes(32).toString("hex"), role: "admin" })
  admins = (await M.User.find({ role: "admin", status: "active" }).select("_id").lean()).map((a) => a._id)
  assert.equal(admins.length, 2)
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

const minutesFrom = (from: Date, m: number) => new Date(from.getTime() + m * 60_000)
const daysAhead = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}
/** How many of a notice each person got, in `people` order. */
const noticesFor = async (people: Array<Types.ObjectId | string>, title: string | RegExp) =>
  Promise.all(people.map((user) => M.Notification.countDocuments({ user, title })))
const eachAdminOnce = [1, 1]

describe("a wallet top-up marked unknown", () => {
  /** A top-up whose card never answered, old enough for the job to give it up as unknown. */
  async function stuckFunding() {
    const own = (await M.Wallet.findOne({ owner: arben, kind: "family" }).lean())!
    return M.WalletFunding.create({
      wallet: own._id,
      user: arben,
      amountCents: 2500,
      currency: "EUR",
      reference: `WT-${randomBytes(5).toString("hex").toUpperCase()}`,
      provider: "test",
      createdAt: minutesFrom(new Date(), -30),
    })
  }
  const notices = async (reference: string) => ({
    customer: await M.Notification.countDocuments({ user: arben, title: `Top-up ${reference} needs checking` }),
    admins: await noticesFor(admins, `Check top-up ${reference}`),
  })
  /** Holds (or fails) the write that marks this funding's alerts sent. */
  const atAlertedWrite = (fundingId: Types.ObjectId, entered: () => void, release: Promise<void>, error?: Error) =>
    stallFirstQueryWhere(
      M.WalletFunding,
      "updateOne",
      (filter) => String((filter as { _id?: unknown })._id) === String(fundingId) && "alertedAt" in (filter as object),
      entered,
      release,
      error,
    )

  it("tells the customer and each admin once when a second run overlaps the first", async () => {
    const funding = await stuckFunding()
    const reached = gate()
    const release = gate()
    const undo = atAlertedWrite(funding._id, reached.open, release.passed)
    try {
      const first = wallet.settleWalletFundings()
      await reached.passed // the first run has sent its notices, and not yet marked them sent
      await wallet.settleWalletFundings()
      release.open()
      await first
    } finally {
      undo()
    }
    assert.deepEqual(await notices(funding.reference), { customer: 1, admins: eachAdminOnce })
    assert.ok((await M.WalletFunding.findById(funding._id).lean())!.alertedAt)
  })

  it("tells them once when a run stops after sending and the next one sends again", async () => {
    const funding = await stuckFunding()
    const undo = atAlertedWrite(funding._id, () => {}, Promise.resolve(), new Error("process stopped"))
    try {
      await assert.rejects(wallet.settleWalletFundings(), /process stopped/)
    } finally {
      undo()
    }
    assert.equal((await M.WalletFunding.findById(funding._id).lean())!.alertedAt, undefined, "not marked sent")
    await wallet.settleWalletFundings()
    assert.deepEqual(await notices(funding.reference), { customer: 1, admins: eachAdminOnce })
    assert.ok((await M.WalletFunding.findById(funding._id).lean())!.alertedAt)
  })
})

describe("a booking released by the scheduled job", () => {
  let offeringId: string
  let recipientId: string
  let providerUser: Types.ObjectId

  before(async () => {
    const offering = (await M.Offering.findOne({ active: true }).lean())!
    const provider = (await M.Vendor.findById(offering.vendor).lean())!
    offeringId = offering._id.toString()
    providerUser = provider.user
    recipientId = (await M.Recipient.findOne({ owner: arben, city: { $in: provider.serviceCities } }).lean())!._id.toString()
  })

  /** Books a slot whose placement stops right after the charge: the booking is left awaiting payment. */
  async function bookingInterruptedAfterCharge(days: number) {
    const update = M.Booking.findOneAndUpdate.bind(M.Booking)
    M.Booking.findOneAndUpdate = (() => {
      throw new Error("process stopped")
    }) as unknown as typeof M.Booking.findOneAndUpdate
    try {
      await assert.rejects(orders.requestBooking(arben, { offeringId, recipientId, date: daysAhead(days), timeSlot: "08:00–10:00", notes: undefined }), /process stopped/)
    } finally {
      M.Booking.findOneAndUpdate = update
    }
    const booking = (await M.Booking.findOne({ customer: arben }).sort({ createdAt: -1 }).lean())!
    assert.equal(booking.status, "awaiting_payment")
    return booking
  }

  it("that was paid for tells the provider once, though its own event tells them too", async () => {
    const booking = await bookingInterruptedAfterCharge(40)
    assert.ok(await M.Transaction.exists({ subjectId: booking._id, type: "charge", status: "succeeded" }))
    const now = minutesFrom(new Date(), holds.ABANDONED_HOLD_AFTER_MS / 60_000 + 1)

    // Two overlapping runs, then the outbox pass that comes after them in the same job.
    const runs = await Promise.all([holds.releaseAbandonedBookingHolds(now), holds.releaseAbandonedBookingHolds(now)])
    assert.equal(runs[0].confirmed + runs[1].confirmed, 1, "one run moves it")
    await outbox.runOutbox(minutesFrom(now, outbox.SETTLE_AFTER_MS / 60_000 + 1))

    assert.equal((await M.Booking.findById(booking._id).lean())!.status, "requested")
    assert.equal(await M.Notification.countDocuments({ user: providerUser, title: "New booking request", body: { $regex: `^${booking.reference}:` } }), 1)
  })

  it("whose payment was never recorded tells the customer and each admin once", async () => {
    const booking = await bookingInterruptedAfterCharge(41)
    await M.Transaction.deleteMany({ subjectId: booking._id })
    await M.PaymentAttempt.deleteMany({ subjectId: booking._id })
    const now = minutesFrom(new Date(), holds.ABANDONED_HOLD_AFTER_MS / 60_000 + 1)

    await Promise.all([holds.releaseAbandonedBookingHolds(now), holds.releaseAbandonedBookingHolds(now)])

    assert.equal((await M.Booking.findById(booking._id).lean())!.status, "payment_failed")
    assert.equal(await M.Notification.countDocuments({ user: arben, title: `Booking ${booking.reference} not placed` }), 1)
    assert.deepEqual(await noticesFor(admins, `Check payment for ${booking.reference}`), eachAdminOnce)
  })

  it("still tells the customer and support, once, when sending failed right after the move (DC-009)", async () => {
    const booking = await bookingInterruptedAfterCharge(42)
    await M.Transaction.deleteMany({ subjectId: booking._id })
    await M.PaymentAttempt.deleteMany({ subjectId: booking._id })
    const now = minutesFrom(new Date(), holds.ABANDONED_HOLD_AFTER_MS / 60_000 + 1)

    // Every notice fails while the job runs: as if it stopped just after the move.
    const create = M.Notification.create.bind(M.Notification)
    M.Notification.create = (() => Promise.reject(new Error("process stopped"))) as unknown as typeof M.Notification.create
    try {
      assert.equal((await holds.releaseAbandonedBookingHolds(now)).unknown, 1)
    } finally {
      M.Notification.create = create
    }
    assert.equal((await M.Booking.findById(booking._id).lean())!.status, "payment_failed")
    assert.equal(await M.Notification.countDocuments({ user: arben, title: `Booking ${booking.reference} not placed` }), 0, "nothing was sent")

    // The move's event is still owed, so the next runs send the notices, once.
    await outbox.runOutbox(minutesFrom(now, 24 * 60))
    await outbox.runOutbox(minutesFrom(now, 48 * 60))
    assert.equal(await M.Notification.countDocuments({ user: arben, title: `Booking ${booking.reference} not placed` }), 1)
    assert.deepEqual(await noticesFor(admins, `Check payment for ${booking.reference}`), eachAdminOnce)
  })

  it("whose charge was declined tells the customer but not support", async () => {
    const booking = await bookingInterruptedAfterCharge(43)
    await M.Transaction.updateOne({ subjectId: booking._id, type: "charge" }, { $set: { status: "failed", failureReason: "Card declined" } })
    const now = minutesFrom(new Date(), holds.ABANDONED_HOLD_AFTER_MS / 60_000 + 1)

    assert.equal((await holds.releaseAbandonedBookingHolds(now)).failed, 1)
    assert.equal(await M.Notification.countDocuments({ user: arben, title: `Booking ${booking.reference} not placed` }), 1)
    assert.equal(await M.Notification.countDocuments({ title: `Check payment for ${booking.reference}` }), 0)
  })

  it("but a payment that fails any other way sends no released-slot notice", async () => {
    const booking = await bookingInterruptedAfterCharge(44)
    const { transition } = await import("./core")
    const { bookingMachine } = await import("../domain/workflow")
    await transition({ model: M.Booking, machine: bookingMachine, doc: booking, to: "payment_failed", actor: "system", note: "Card declined" })
    await outbox.runOutbox(minutesFrom(new Date(), 24 * 60))
    assert.equal(await M.Notification.countDocuments({ title: { $in: [`Booking ${booking.reference} not placed`, `Check payment for ${booking.reference}`] } }), 0)
  })
})

describe("a missed deadline", () => {
  let productId: string
  let recipientId: string
  let shopUser: Types.ObjectId

  before(async () => {
    const flora = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
    shopUser = flora.user
    productId = (await M.Product.findOne({ vendor: flora._id, active: true }).lean())!._id.toString()
    recipientId = (await M.Recipient.findOne({ owner: arben, city: { $in: flora.serviceCities } }).lean())!._id.toString()
  })

  const place = () => orders.placeGiftOrder(arben, { productId, quantity: 1, recipientId, deliveryDate: daysAhead(3), message: undefined })
  /** Past the acceptance deadline: 12 hours after payment. */
  const lateBy = () => new Date(Date.now() + 13 * 3_600_000)
  const afterRetryWindow = (from: Date) => new Date(from.getTime() + escalations.ALERT_RETRY_AFTER_MS + 60_000)
  const notices = async (reference: string) => ({
    admins: await noticesFor(admins, `Late: ${reference}`),
    shop: await M.Notification.countDocuments({ user: shopUser, title: `Please answer ${reference}` }),
  })
  /** Holds (or fails) the write that marks this order's alert sent. */
  const atNotifiedWrite = (orderId: Types.ObjectId, entered: () => void, release: Promise<void>, error?: Error) =>
    stallFirstQueryWhere(
      M.GiftOrder,
      "updateOne",
      (filter, update) => String((filter as { _id?: unknown })._id) === String(orderId) && JSON.stringify(update).includes("notifiedAt"),
      entered,
      release,
      error,
    )

  it("alerts each admin and the shop once when a run stalls past the retry window and the next one takes over", async () => {
    const order = await place()
    const late = lateBy()
    const reached = gate()
    const release = gate()
    const undo = atNotifiedWrite(order._id, reached.open, release.passed)
    try {
      const first = escalations.escalateMissedDeadlines(late)
      await reached.passed // the first run has sent, and not yet marked it sent
      await escalations.escalateMissedDeadlines(afterRetryWindow(late)) // its claim looks stale
      release.open()
      await first
    } finally {
      undo()
    }
    assert.deepEqual(await notices(order.reference), { admins: eachAdminOnce, shop: 1 })
    assert.ok((await M.GiftOrder.findById(order._id).lean())!.escalations[0].notifiedAt)
  })

  it("alerts them once when a run stops after sending and a later one sends again", async () => {
    const order = await place()
    const late = lateBy()
    const logged = console.error
    const lines: unknown[][] = []
    console.error = (...args: unknown[]) => void lines.push(args)
    const undo = atNotifiedWrite(order._id, () => {}, Promise.resolve(), new Error("process stopped"))
    try {
      assert.equal((await escalations.escalateMissedDeadlines(late)).failed, 1)
    } finally {
      undo()
      console.error = logged
    }
    const alertFailures = lines
      .map(([line]) => String(line))
      .filter((text) => text.startsWith("{")) // not Node's own warnings
      .map((text) => JSON.parse(text) as Record<string, unknown>).filter((l) => l.scope === "escalations" && l.msg === "alert failed" && l.order === order.reference)
    assert.equal(alertFailures.length, 1)
    assert.equal((await M.GiftOrder.findById(order._id).lean())!.escalations[0].notifiedAt, undefined, "not marked sent")

    await escalations.escalateMissedDeadlines(afterRetryWindow(late))
    assert.deepEqual(await notices(order.reference), { admins: eachAdminOnce, shop: 1 })
    assert.ok((await M.GiftOrder.findById(order._id).lean())!.escalations[0].notifiedAt)
  })
})

describe("a birthday reminder", () => {
  it("is sent once when two runs check for it at the same moment", async () => {
    const base = (await M.Recipient.findOne({ owner: arben }).lean())!
    const soon = new Date()
    soon.setDate(soon.getDate() + 3)
    const { _id, createdAt, updatedAt, ...fields } = base as typeof base & { createdAt?: Date; updatedAt?: Date }
    void [_id, createdAt, updatedAt]
    const cousin = await M.Recipient.create({ ...fields, fullName: "Drita Cousin", birthday: { month: soon.getMonth() + 1, day: soon.getDate() } })

    const now = new Date()
    const undo = pairQueries(M.Notification, "exists") // both runs see no reminder yet, then both act
    const sent = await Promise.all([reminders.sendBirthdayReminders(now), reminders.sendBirthdayReminders(now)]).finally(undo)
    assert.equal(await M.Notification.countDocuments({ user: arben, href: { $regex: `for=${cousin._id}&` } }), 1)
    const reminded = await M.Notification.countDocuments({ href: { $regex: "^/gifts\\?for=" } })
    assert.ok(reminded >= 1)
    assert.equal(sent[0] + sent[1], reminded, "each reminder is counted by the run that sent it")

    assert.equal(await reminders.sendBirthdayReminders(now), 0, "a later run sends nothing")
  })
})

describe("wallet balances that don't match their ledger", () => {
  const title = "Wallet balances don't match their ledger"

  it("remind each admin once a day, however many runs overlap, and again at once if another wallet goes wrong", async () => {
    const tampered = await wallet.createFamilyWallet(arben, "Tampered")
    await M.Wallet.updateOne({ _id: tampered._id }, { $inc: { balanceCents: 5000 } })
    const today = new Date()
    today.setUTCHours(12, 0, 0, 0) // so an hour later is still the same day

    await Promise.all([wallet.reconcileWallets(today), wallet.reconcileWallets(today)])
    assert.deepEqual(await noticesFor(admins, title), eachAdminOnce)

    await wallet.reconcileWallets(minutesFrom(today, 60))
    assert.deepEqual(await noticesFor(admins, title), eachAdminOnce, "the hourly run the same day stays quiet")

    const another = await wallet.createFamilyWallet(arben, "Also tampered")
    await M.Wallet.updateOne({ _id: another._id }, { $inc: { balanceCents: 100 } })
    await wallet.reconcileWallets(today)
    assert.deepEqual(await noticesFor(admins, title), [2, 2], "a different set is news")

    await Promise.all([wallet.reconcileWallets(minutesFrom(today, 24 * 60)), wallet.reconcileWallets(minutesFrom(today, 24 * 60))])
    assert.deepEqual(await noticesFor(admins, title), [3, 3], "still wrong the next day: one reminder each")
  })
})
