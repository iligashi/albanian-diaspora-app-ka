/**
 * End-to-end checks of the order workflows against a real (in-memory) MongoDB.
 * Run with `npm run test:integration` (uses mongodb-memory-server).
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { testPhoto } from "./test-photos"
import mongoose, { type Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

// Loaded in before(), after the env is set (lib/env reads it on first use).
let Bill: typeof import("../models").Bill
let Booking: typeof import("../models").Booking
let Notification: typeof import("../models").Notification
let Offering: typeof import("../models").Offering
let Product: typeof import("../models").Product
let Recipient: typeof import("../models").Recipient
let Transaction: typeof import("../models").Transaction
let User: typeof import("../models").User
let Vendor: typeof import("../models").Vendor
let orders: typeof import("./orders")
let admin: typeof import("./admin")
let media: typeof import("./media")
let adminOrders: typeof import("./admin-orders")
let AppError: typeof import("./core").AppError
let GiftOrder: typeof import("../models").GiftOrder
let env: typeof import("../env").env
let resetEnvForTests: typeof import("../env").resetEnvForTests
let cardPayments: typeof import("../payments").cardPayments
const DEMO_ACCOUNTS = { customer: "arben@demo.test", giftVendor: "flora@demo.test", serviceVendor: "pastrim@demo.test" }

let server: MongoMemoryServer
let customerId: string
let adminId: string
let flora: { id: string; userId: string }
let pastrim: { id: string; userId: string }
let recipientPrishtina: string
let recipientDrenas: string

function inDays(n: number) {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

before(async () => {
  ;({ Bill, Booking, Notification, Offering, Product, Recipient, Transaction, User, Vendor } = await import("../models"))
  orders = await import("./orders")
  admin = await import("./admin")
  media = await import("./media")
  adminOrders = await import("./admin-orders")
  ;({ AppError } = await import("./core"))
  ;({ GiftOrder } = await import("../models"))
  ;({ env, resetEnvForTests } = await import("../env"))
  ;({ cardPayments } = await import("../payments"))
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("workflow-tests"))
  await seedDemoData()
  // The indexes production has (unique keys the services rely on), built before any test runs.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  const customer = await User.findOne({ email: DEMO_ACCOUNTS.customer }).lean()
  customerId = customer!._id.toString()
  adminId = (await User.findOne({ role: "admin" }).lean())!._id.toString()
  const recipients = await Recipient.find({ owner: customerId }).lean()
  recipientPrishtina = recipients.find((r) => r.city === "Prishtinë")!._id.toString()
  recipientDrenas = recipients.find((r) => r.city === "Drenas")!._id.toString()
  for (const [email, set] of [
    [DEMO_ACCOUNTS.giftVendor, (v: { id: string; userId: string }) => (flora = v)],
    [DEMO_ACCOUNTS.serviceVendor, (v: { id: string; userId: string }) => (pastrim = v)],
  ] as const) {
    const user = await User.findOne({ email }).lean()
    const vendor = await Vendor.findOne({ user: user!._id }).lean()
    set({ id: vendor!._id.toString(), userId: user!._id.toString() })
  }
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

describe("bills", () => {
  it("charges the customer, then lets an admin settle with a receipt", async () => {
    const bill = await orders.payBill(customerId, { recipientId: recipientPrishtina, provider: "ipko", accountNumber: "C-555", amount: 2990, period: undefined })
    assert.equal(bill.status, "paid")
    assert.equal(bill.totalCents, 2990 + 99)
    const charge = await Transaction.findOne({ subjectId: bill._id, type: "charge" }).lean()
    assert.equal(charge?.amountCents, bill.totalCents)

    await admin.settleBill(bill._id.toString(), "IPKO-123")
    const settled = await Bill.findById(bill._id).lean()
    assert.equal(settled?.status, "settled")
    assert.equal(settled?.settlementReference, "IPKO-123")
    assert.ok(await Notification.exists({ user: customerId, title: new RegExp(bill.reference) }))
  })

  it("refunds a bill exactly once", async () => {
    const bill = await orders.payBill(customerId, { recipientId: recipientPrishtina, provider: "kesco", accountNumber: "1", amount: 5000, period: undefined })
    await admin.refundBill(bill._id.toString(), "Wrong customer number")
    await assert.rejects(admin.refundBill(bill._id.toString(), "again"))
    const refunds = await Transaction.find({ subjectId: bill._id, type: "refund" }).lean()
    assert.equal(refunds.length, 1)
    assert.equal(refunds[0].amountCents, bill.totalCents)
  })

  it("rejects paying for someone who isn't your family member", async () => {
    const stranger = await Recipient.create({ owner: new mongoose.Types.ObjectId(), fullName: "X", relationship: "other", city: "Prizren", addressLine: "x" })
    await assert.rejects(
      orders.payBill(customerId, { recipientId: stranger._id.toString(), provider: "kesco", accountNumber: "1", amount: 100, period: undefined }),
      AppError,
    )
  })
})

describe("card payments on a deployment (review finding DC-005)", () => {
  const vars = process.env as Record<string, string | undefined>
  // MONGODB_URI is only read by env() here (the tests connect directly), but production refuses "memory".
  const saved = { NODE_ENV: vars.NODE_ENV, APP_ENV: vars.APP_ENV, ALLOW_TEST_PAYMENTS: vars.ALLOW_TEST_PAYMENTS, MONGODB_URI: vars.MONGODB_URI }
  /** A production build, as deployed with these variables (unset when not given). */
  function deployed(set: { APP_ENV?: string; ALLOW_TEST_PAYMENTS?: string } = {}) {
    Object.assign(vars, { NODE_ENV: "production", MONGODB_URI: "mongodb://unused" })
    for (const key of ["APP_ENV", "ALLOW_TEST_PAYMENTS"] as const) {
      if (set[key] === undefined) delete vars[key]
      else vars[key] = set[key]
    }
    resetEnvForTests()
  }
  after(() => {
    Object.assign(vars, saved)
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete vars[key]
    resetEnvForTests()
  })

  async function tryGiftOrder() {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    return orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(2), message: undefined })
  }

  it("refuses the test provider in production before creating anything", async () => {
    deployed()
    const [ordersBefore, chargesBefore] = await Promise.all([GiftOrder.countDocuments(), Transaction.countDocuments()])
    await assert.rejects(tryGiftOrder(), (e: Error) => e instanceof AppError && /aren't available yet/.test(e.message))
    assert.equal(await GiftOrder.countDocuments(), ordersBefore)
    assert.equal(await Transaction.countDocuments(), chargesBefore)
  })

  it("has no setting that lets production take test payments: the old ALLOW_TEST_PAYMENTS opt-in does nothing", async () => {
    for (const appEnv of [undefined, "production"]) {
      deployed({ APP_ENV: appEnv, ALLOW_TEST_PAYMENTS: "true" })
      assert.equal(cardPayments(), "unavailable")
      const ordersBefore = await GiftOrder.countDocuments()
      await assert.rejects(tryGiftOrder(), (e: Error) => e instanceof AppError && /aren't available yet/.test(e.message))
      assert.equal(await GiftOrder.countDocuments(), ordersBefore)
    }
  })

  it("takes test payments on a demo or staging deployment, which says so on every page", async () => {
    for (const appEnv of ["demo", "staging"]) {
      deployed({ APP_ENV: appEnv })
      assert.equal(cardPayments(), "test")
      assert.equal((await tryGiftOrder()).paymentStatus, "paid")
    }
  })

  it("won't run a deployment as development, or guess what a misspelt environment means", () => {
    deployed({ APP_ENV: "development" })
    assert.throws(() => env(), /APP_ENV=development is for local development only/)
    deployed({ APP_ENV: "prod" })
    assert.throws(() => env(), /APP_ENV/)
  })
})

describe("gift orders", () => {
  it("walks from paid to delivered, driven by the vendor", async () => {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    const order = await orders.placeGiftOrder(customerId, {
      productId: product!._id.toString(),
      quantity: 2,
      recipientId: recipientPrishtina,
      deliveryDate: inDays(3),
      message: "Për ty",
    })
    assert.equal(order.paymentStatus, "paid")
    assert.equal(order.fulfilmentStatus, "pending_acceptance")
    assert.equal(order.subtotalCents, product!.priceCents * 2)

    const vendor = { id: flora.userId, role: "vendor" as const }
    await orders.updateGiftOrder(vendor, order._id.toString(), "accepted")
    // Once accepted, the customer can no longer cancel.
    await assert.rejects(orders.updateGiftOrder({ id: customerId, role: "customer" }, order._id.toString(), "cancelled"))
    await orders.updateGiftOrder(vendor, order._id.toString(), "preparing")
    await orders.updateGiftOrder(vendor, order._id.toString(), "ready")
    // It goes out on the delivery day, not before.
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "dispatched"), /delivery day/)
    await GiftOrder.collection.updateOne({ _id: order._id }, { $set: { deliveryDate: inDays(0) } })
    await orders.updateGiftOrder(vendor, order._id.toString(), "dispatched")
    // No photo yet: the shop can't claim delivery.
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "delivered"), /delivery photo/)
    const photo = (await media.readUpload(await testPhoto(301), "photo"))!
    await media.addProof(vendor, "gift", order._id.toString(), photo)
    const done = await orders.updateGiftOrder(vendor, order._id.toString(), "delivered")
    assert.equal(done.fulfilmentStatus, "delivered")
    assert.equal(done.paymentStatus, "paid")
    assert.deepEqual(
      done.events.map((e) => `${e.machine}:${e.status}`),
      [
        "gift_payment:awaiting_payment",
        "gift_payment:paid",
        "gift_fulfilment:pending_acceptance",
        "gift_fulfilment:accepted",
        "gift_fulfilment:preparing",
        "gift_fulfilment:ready",
        "gift_fulfilment:dispatched",
        "gift_fulfilment:delivered",
      ],
    )
  })

  it("refunds when the customer cancels before the shop accepts", async () => {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    const order = await orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(2), message: undefined })
    await orders.updateGiftOrder({ id: customerId, role: "customer" }, order._id.toString(), "cancelled")
    const refund = await Transaction.findOne({ subjectId: order._id, type: "refund" }).lean()
    assert.equal(refund?.amountCents, order.totalCents)
  })

  it("needs a reason to reject, shares it with the customer and records who did it", async () => {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    const order = await orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(2), message: undefined })
    const vendor = { id: flora.userId, role: "vendor" as const }
    await assert.rejects(orders.updateGiftOrder(vendor, order._id.toString(), "rejected"), /reason/)
    assert.equal(await Transaction.countDocuments({ subjectId: order._id, type: "refund" }), 0)

    const rejected = await orders.updateGiftOrder(vendor, order._id.toString(), "rejected", "  Peonies are out of season  ")
    const last = rejected.events.findLast((e) => e.machine === "gift_fulfilment")!
    assert.equal(last.status, "rejected")
    assert.equal(last.note, "Peonies are out of season")
    assert.equal(rejected.paymentStatus, "refunded")
    assert.equal(last.by?.toString(), flora.userId)
    assert.equal(rejected.events[0].by?.toString(), customerId)
    assert.ok(await Notification.exists({ user: customerId, body: /Reason: Peonies are out of season/ }))
  })

  it("won't let another vendor touch the order", async () => {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    const order = await orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(2), message: undefined })
    await assert.rejects(orders.updateGiftOrder({ id: pastrim.userId, role: "vendor" }, order._id.toString(), "accepted"), /Not found/)
  })

  it("refuses delivery to a town the shop doesn't cover", async () => {
    const dukagjini = await Vendor.findOne({ businessName: "Ëmbëlsira Dukagjini" }).lean()
    const product = await Product.findOne({ vendor: dukagjini!._id }).lean()
    await assert.rejects(
      orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientDrenas, deliveryDate: inDays(2), message: undefined }),
      /doesn't deliver to Drenas/,
    )
  })
})

/**
 * As if the visit day had come: moves the booking to a past day, a different one each
 * time so two open bookings never share a slot (the slot index would refuse it). The
 * date is fixed once booked, so the change goes straight to the collection.
 */
let pastDays = 0
const visitDayComes = (id: Types.ObjectId) => Booking.collection.updateOne({ _id: id }, { $set: { date: inDays(-++pastDays) } })

describe("bookings", () => {
  it("lets support cancel and refund a booking a suspended provider can no longer finish", async () => {
    const offering = await Offering.findOne({ vendor: pastrim.id }).lean()
    const booking = await orders.requestBooking(customerId, { offeringId: offering!._id.toString(), recipientId: recipientDrenas, date: inDays(6), timeSlot: "14:00–16:00", notes: undefined })
    const vendor = { id: pastrim.userId, role: "vendor" as const }
    await orders.updateBooking(vendor, booking._id.toString(), "confirmed")
    await visitDayComes(booking._id)
    await orders.updateBooking(vendor, booking._id.toString(), "in_progress")

    assert.ok((await admin.setVendorStatus(adminId, pastrim.id, "suspended", "Under review")) >= 1)
    await assert.rejects(orders.updateBooking(vendor, booking._id.toString(), "completed"), /suspended/)

    const adminUser = await User.findOne({ role: "admin" }).lean()
    const support = { id: adminUser!._id.toString(), role: "admin" as const }
    await assert.rejects(orders.updateBooking(support, booking._id.toString(), "cancelled"), /reason/)
    const cancelled = await orders.updateBooking(support, booking._id.toString(), "cancelled", "Provider suspended mid-job")
    assert.equal(cancelled.status, "cancelled")
    assert.equal((await Transaction.findOne({ subjectId: booking._id, type: "refund" }).lean())?.amountCents, booking.totalCents)

    await admin.setVendorStatus(adminId, pastrim.id, "approved")
  })

  it("goes requested → confirmed → in progress → completed → reviewed, updating the vendor rating", async () => {
    const offering = await Offering.findOne({ vendor: pastrim.id }).lean()
    const booking = await orders.requestBooking(customerId, {
      offeringId: offering!._id.toString(),
      recipientId: recipientDrenas,
      date: inDays(10),
      timeSlot: "14:00–16:00",
      notes: undefined,
    })
    assert.equal(booking.status, "requested")

    const vendor = { id: pastrim.userId, role: "vendor" as const }
    await orders.updateBooking(vendor, booking._id.toString(), "confirmed")
    // The job starts on the day of the visit, not before: nobody is paid for a visit that hasn't happened.
    await assert.rejects(orders.updateBooking(vendor, booking._id.toString(), "in_progress"), /day of the visit/)
    assert.equal((await Booking.findById(booking._id).lean())?.status, "confirmed")
    await visitDayComes(booking._id)
    await orders.updateBooking(vendor, booking._id.toString(), "in_progress")
    await orders.updateBooking(vendor, booking._id.toString(), "completed")
    await orders.reviewBooking(customerId, { bookingId: booking._id.toString(), rating: 4, comment: "Shumë mirë" })
    await assert.rejects(orders.reviewBooking(customerId, { bookingId: booking._id.toString(), rating: 1, comment: undefined }), /once/)

    const v = await Vendor.findById(pastrim.id).lean()
    assert.equal(v?.ratingCount, 1)
    assert.equal(v?.ratingAverage, 4)
  })

  it("blocks double-booking the same vendor slot", async () => {
    const offering = await Offering.findOne({ vendor: pastrim.id }).lean()
    const input = { offeringId: offering!._id.toString(), recipientId: recipientDrenas, date: inDays(12), timeSlot: "08:00–10:00" as const, notes: undefined }
    await orders.requestBooking(customerId, input)
    await assert.rejects(orders.requestBooking(customerId, input), /just taken/)
  })

  it("only lets one of two simultaneous transitions win", async () => {
    const offering = await Offering.findOne({ vendor: pastrim.id }).lean()
    const booking = await orders.requestBooking(customerId, {
      offeringId: offering!._id.toString(),
      recipientId: recipientDrenas,
      date: inDays(14),
      timeSlot: "10:00–12:00",
      notes: undefined,
    })
    const results = await Promise.allSettled([
      orders.updateBooking({ id: pastrim.userId, role: "vendor" }, booking._id.toString(), "declined", "Fully booked that day"),
      orders.updateBooking({ id: customerId, role: "customer" }, booking._id.toString(), "cancelled"),
    ])
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
    const refunds = await Transaction.countDocuments({ subjectId: booking._id, type: "refund" })
    assert.equal(refunds, 1)
    const final = await Booking.findById(booking._id).lean()
    assert.ok(final && ["declined", "cancelled"].includes(final.status))
  })
})

describe("vendor approval", () => {
  it("hides suspended vendors' listings from new orders", async () => {
    await admin.setVendorStatus(adminId, flora.id, "suspended", "Paperwork expired")
    const product = await Product.findOne({ vendor: flora.id }).lean()
    await assert.rejects(
      orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(2), message: undefined }),
      /isn't taking orders/,
    )
    await admin.setVendorStatus(adminId, flora.id, "approved")
  })

  it("stops a suspended shop from acting on its open orders and hands them to support", async () => {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    const place = () =>
      orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(4), message: undefined })
    const placed = await place()
    const accepted = await place()
    const vendor = { id: flora.userId, role: "vendor" as const }
    await orders.updateGiftOrder(vendor, accepted._id.toString(), "accepted")

    const open = await admin.setVendorStatus(adminId, flora.id, "suspended", "Complaints under review")
    assert.ok(open >= 2)
    const adminUser = await User.findOne({ role: "admin" }).lean()
    assert.ok(await Notification.exists({ user: adminUser!._id, body: new RegExp(accepted.reference) }))

    await assert.rejects(orders.updateGiftOrder(vendor, placed._id.toString(), "accepted"), /suspended/)
    await assert.rejects(orders.updateGiftOrder(vendor, accepted._id.toString(), "preparing"), /suspended/)

    // Support cancels instead; the customer is refunded.
    await orders.updateGiftOrder({ id: adminUser!._id.toString(), role: "admin" }, accepted._id.toString(), "cancelled", "Shop suspended")
    const refund = await Transaction.findOne({ subjectId: accepted._id, type: "refund" }).lean()
    assert.equal(refund?.amountCents, accepted.totalCents)

    await admin.setVendorStatus(adminId, flora.id, "approved")
    await orders.updateGiftOrder(vendor, placed._id.toString(), "accepted")
  })

  it("gives support a searchable gift order list that flags late and stuck orders", async () => {
    const product = await Product.findOne({ vendor: flora.id }).lean()
    const order = await orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(3), message: undefined })
    const ref = order.reference

    // Found by reference prefix (case-insensitive) and by the customer's email.
    const byRef = await adminOrders.findGiftOrders({ view: "all", q: ref.slice(0, 6).toLowerCase() })
    assert.ok(byRef.orders.some((o) => o.reference === ref))
    // …and by the code alone, as people copy it without the "GF-".
    const byCode = await adminOrders.findGiftOrders({ view: "all", q: ref.slice(3, 7) })
    assert.ok(byCode.orders.some((o) => o.reference === ref))
    const customer = await User.findById(customerId).lean()
    const byEmail = await adminOrders.findGiftOrders({ view: "all", q: customer!.email.toUpperCase() })
    assert.ok(byEmail.orders.length > 0 && byEmail.orders.every((o) => o.customerName === `${customer!.firstName} ${customer!.lastName}`))
    // Regex metacharacters are stripped, not interpreted.
    assert.equal((await adminOrders.findGiftOrders({ view: "all", q: ".*" })).orders.length, 0)

    // On track until the acceptance deadline (12h after payment here, as delivery is days away),
    // then "not accepted", and still that (the earliest missed step) after the delivery date.
    const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000)
    const listed = async (now: Date) => (await adminOrders.findGiftOrders({ view: "attention", now })).orders.find((o) => o.reference === ref)
    assert.equal(await listed(new Date()), undefined)
    assert.equal(await listed(hoursFromNow(11)), undefined)
    assert.equal((await listed(hoursFromNow(13)))?.attention, "not_accepted")
    assert.equal((await listed(inDays(5)))?.attention, "not_accepted")
    const row = (await adminOrders.findGiftOrders({ view: "all", q: ref })).orders[0]
    assert.equal(row.turn?.with, "shop")
    assert.equal(row.turn?.task, "acceptance")
    assert.ok(row.turn && Math.abs(row.turn.by.getTime() - hoursFromNow(12).getTime()) < 60_000)

    // A next-day delivery is flagged exactly at its own deadline, whichever rule sets it.
    const soon = await orders.placeGiftOrder(customerId, { productId: product!._id.toString(), quantity: 1, recipientId: recipientPrishtina, deliveryDate: inDays(1), message: undefined })
    const soonRow = (await adminOrders.findGiftOrders({ view: "all", q: soon.reference })).orders[0]
    const at = (offsetMs: number) => new Date(soonRow.turn!.by.getTime() + offsetMs)
    const soonListed = async (now: Date) => (await adminOrders.findGiftOrders({ view: "attention", now })).orders.some((o) => o.reference === soon.reference)
    assert.equal(await soonListed(at(-60_000)), false)
    assert.equal(await soonListed(at(60_000)), true)

    // Once accepted, the next deadline is being out for delivery on the day.
    await orders.updateGiftOrder({ id: flora.userId, role: "vendor" }, order._id.toString(), "accepted")
    assert.equal(await listed(hoursFromNow(13)), undefined)
    assert.equal((await listed(inDays(5)))?.attention, "not_dispatched")

    // The detail names the user behind each event and lists the charge.
    const detail = await adminOrders.giftOrderDetail(order._id.toString())
    assert.match(detail!.events.at(-1)!.actor, /^vendor · /)
    assert.equal(detail!.transactions.find((t) => t.type === "charge")?.amountCents, order.totalCents)
    assert.equal(await adminOrders.giftOrderDetail("not-an-id"), null)
  })
})
