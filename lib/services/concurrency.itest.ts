/**
 * Conditional updates and version checks (roadmap task 17, §3.4) against a real
 * (in-memory) MongoDB: a form saved over a newer change is refused instead of
 * silently undoing it, status changes apply once when two people act at once, and
 * checks made before a slow step are repeated in the write itself.
 * Run with `npm run test:integration`.
 */
import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { testPhoto } from "./test-photos"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let vendorSvc: typeof import("./vendor")
let adminSvc: typeof import("./admin")
let plans: typeof import("./plans")
let media: typeof import("./media")
let server: MongoMemoryServer
let arbenId: string
let floraUserId: string
let adminId: string

const CONFLICT = { name: "ConflictError", code: "stale_state" }

/** Of several attempts made at once, how many succeeded; the rest must be conflicts. */
async function winners(attempts: Promise<unknown>[]) {
  const results = await Promise.allSettled(attempts)
  for (const r of results) if (r.status === "rejected") assert.equal((r.reason as { code?: string }).code, "stale_state", String(r.reason))
  return results.filter((r) => r.status === "fulfilled").length
}

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  vendorSvc = await import("./vendor")
  adminSvc = await import("./admin")
  plans = await import("./plans")
  media = await import("./media")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("concurrency-tests"))
  await (await import("../seed")).seedDemoData()
  // These tests rely on unique indexes; wait for them rather than racing Mongoose's background build.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arbenId = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id.toString()
  floraUserId = (await M.User.findOne({ email: "flora@demo.test" }).lean())!._id.toString()
  adminId = (await M.User.findOne({ role: "admin" }).lean())!._id.toString()
})

// One customer places every order here, more than an hour allows.
beforeEach(async () => {
  await M.RateLimit.deleteMany({})
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

describe("forms carry the version they were opened with", () => {
  const productForm = (price: number) => ({ name: "Seasonal bouquet", category: "flowers" as const, price, description: "Fresh seasonal flowers.", active: true })

  it("a save from an older copy of a product is refused and leaves the newer price", async () => {
    const vendor = (await M.Vendor.findOne({ user: floraUserId }).lean())!
    const product = (await M.Product.findOne({ vendor: vendor._id }).lean())!
    const id = product._id.toString()
    const opened = product.version ?? 0

    await vendorSvc.saveProduct(floraUserId, productForm(4000), { id, version: opened })
    await assert.rejects(vendorSvc.saveProduct(floraUserId, productForm(3500), { id, version: opened }), CONFLICT)

    const stored = (await M.Product.findById(id).lean())!
    assert.equal(stored.priceCents, 4000, "the stale save didn't undo the price change")
    assert.equal(stored.version, opened + 1)
  })

  it("of two saves from the same copy, exactly one wins", async () => {
    const product = (await M.Product.findOne({ name: "Seasonal bouquet" }).lean())!
    const id = product._id.toString()
    const version = product.version ?? 0
    assert.equal(await winners([4100, 4200, 4300].map((p) => vendorSvc.saveProduct(floraUserId, productForm(p), { id, version }))), 1)
    assert.equal((await M.Product.findById(id).lean())!.version, version + 1)
  })

  it("records saved before versions existed count as version 0", async () => {
    const product = (await M.Product.findOne({ name: "Seasonal bouquet" }).lean())!
    await M.Product.collection.updateOne({ _id: product._id }, { $unset: { version: "" } })
    await vendorSvc.saveProduct(floraUserId, productForm(3600), { id: product._id.toString(), version: 0 })
    const stored = (await M.Product.findById(product._id).lean())!
    assert.equal(stored.version, 1)
    assert.equal(stored.priceCents, 3600)
  })

  it("an unknown product is still 'not found', not a conflict", async () => {
    await assert.rejects(vendorSvc.saveProduct(floraUserId, productForm(1), { id: new Types.ObjectId().toString(), version: 0 }), /not found/)
  })

  it("a family member's address fixed in one tab isn't undone by a stale form in another", async () => {
    const recipient = (await M.Recipient.findOne({ owner: arbenId }).lean())!
    const id = recipient._id.toString()
    const opened = recipient.version ?? 0
    const form = (addressLine: string) => ({ fullName: recipient.fullName, relationship: recipient.relationship, phone: recipient.phone ?? undefined, city: recipient.city, addressLine, notes: undefined, birthdayMonth: undefined, birthdayDay: undefined })

    await orders.saveRecipient(arbenId, form("Rr. e Re 1, hyrja 2") as never, { id, version: opened })
    await assert.rejects(orders.saveRecipient(arbenId, form("Old address 9") as never, { id, version: opened }), CONFLICT)
    assert.equal((await M.Recipient.findById(id).lean())!.addressLine, "Rr. e Re 1, hyrja 2")

    assert.equal(await winners(["A 1", "B 2"].map((a) => orders.saveRecipient(arbenId, form(a) as never, { id, version: opened + 1 }))), 1)
  })

  it("adding the same family member twice, like a double click, saves them once", async () => {
    const known = (await M.Recipient.findOne({ owner: arbenId }).lean())!
    const form = { fullName: "Drita Krasniqi", relationship: known.relationship, phone: "+383 44 111 222", city: known.city, addressLine: "Rr. Agim Ramadani 5", notes: undefined, birthdayMonth: undefined, birthdayDay: undefined }
    await orders.saveRecipient(arbenId, form as never)
    await assert.rejects(orders.saveRecipient(arbenId, form as never), /already in your family list/)
    assert.equal(await M.Recipient.countDocuments({ owner: arbenId, fullName: "Drita Krasniqi" }), 1)
  })

  it("the business profile needs the version once it exists, and refuses an old one", async () => {
    const vendor = (await M.Vendor.findOne({ user: floraUserId }).lean())!
    const form = (description: string) => ({ businessName: vendor.businessName, kind: vendor.kind, phone: vendor.phone, city: vendor.city, serviceCities: vendor.serviceCities, description })
    const opened = vendor.version ?? 0

    await assert.rejects(vendorSvc.saveVendorProfile(floraUserId, form("No version") as never), CONFLICT)
    await vendorSvc.saveVendorProfile(floraUserId, form("Open every day") as never, opened)
    await assert.rejects(vendorSvc.saveVendorProfile(floraUserId, form("Stale") as never, opened), CONFLICT)
    const stored = (await M.Vendor.findById(vendor._id).lean())!
    assert.equal(stored.description, "Open every day")
    assert.equal(stored.status, vendor.status, "support's decisions aren't part of the profile form")
  })
})

describe("status changes apply once", () => {
  it("two admins suspending a shop at once: one change, one message to the shop", async () => {
    const vendor = (await M.Vendor.findOne({ user: floraUserId }).lean())!
    const before = await M.Notification.countDocuments({ user: floraUserId, title: "Your business was suspended" })
    assert.equal(await winners([1, 2].map(() => adminSvc.setVendorStatus(adminId, vendor._id.toString(), "suspended", "Checking paperwork"))), 1)
    assert.equal(await M.Notification.countDocuments({ user: floraUserId, title: "Your business was suspended" }), before + 1)
    await adminSvc.setVendorStatus(adminId, vendor._id.toString(), "approved")
    await assert.rejects(adminSvc.setVendorStatus(adminId, vendor._id.toString(), "approved"), CONFLICT)
  })

  it("repeating an account change keeps who made it and when", async () => {
    const mira = (await M.User.findOne({ role: "customer", email: { $ne: "arben@demo.test" } }).lean())!
    await adminSvc.setUserStatus(adminId, mira._id.toString(), "disabled")
    const first = (await M.User.findById(mira._id).lean())!.statusChangedAt
    await assert.rejects(adminSvc.setUserStatus(adminId, mira._id.toString(), "disabled"), CONFLICT)
    assert.equal((await M.User.findById(mira._id).lean())!.statusChangedAt?.getTime(), first?.getTime())
    await adminSvc.setUserStatus(adminId, mira._id.toString(), "active")
  })

  it("a plan paused and cancelled at once ends up in one of the two, never resurrected", async () => {
    const plan = (await M.Plan.findOne({ customer: arbenId, status: "active" }).lean())!
    const id = plan._id.toString()
    const won = await winners([plans.setPlanStatus(arbenId, id, "cancelled"), plans.setPlanStatus(arbenId, id, "paused")])
    const status = (await M.Plan.findById(id).lean())!.status
    assert.ok(status === "cancelled" || status === "paused")
    // Both can win only one after the other: the pause lands, then the cancel reads "paused" and
    // cancels it, which is allowed. Never the reverse, so a cancelled plan is never paused again.
    assert.ok(won === 1 || (won === 2 && status === "cancelled"), `${won} winners, ended ${status}`)
    await assert.rejects(plans.setPlanStatus(arbenId, id, status === "paused" ? "paused" : "active"), CONFLICT)
  })

  it("a change that reaches a plan after its cancel is told it was cancelled, a conflict like any other", async () => {
    // The other order the race above can take: the cancel lands before the pause even reads the plan.
    const recipient = (await M.Recipient.findOne({ owner: arbenId }).lean())!
    const plan = await plans.createPlan(arbenId, {
      kind: "bill",
      title: "Water, cancelled first",
      recipientId: recipient._id.toString(),
      interval: "monthly",
      payWith: "card",
      firstOccurrence: new Date(Date.now() + 7 * 864e5),
      bill: { provider: "kru-prishtina", accountNumber: "W-78", amountCents: 1890 },
    })
    const id = plan._id.toString()
    await plans.setPlanStatus(arbenId, id, "cancelled")
    for (const to of ["paused", "active", "cancelled"] as const) {
      await assert.rejects(plans.setPlanStatus(arbenId, id, to), (e: Error) => (e as { code?: string }).code === "stale_state" && /already cancelled/.test(e.message))
    }
  })
})

describe("checks made before a slow step are repeated in the write", () => {
  it("two photos uploaded at once onto 5 stop at 6, and the refused file is removed", async () => {
    const vendor = (await M.Vendor.findOne({ user: floraUserId }).lean())!
    const productId = (await M.Product.findOne({ vendor: vendor._id, active: true }).lean())!._id.toString()
    const recipientId = (await M.Recipient.findOne({ owner: arbenId, city: { $in: vendor.serviceCities } }).lean())!._id.toString()
    const deliveryDate = new Date(Date.now() + 3 * 864e5)
    const order = await orders.placeGiftOrder(arbenId, { productId, quantity: 1, recipientId, deliveryDate, message: undefined })
    await orders.updateGiftOrder({ id: floraUserId, role: "vendor" }, order._id.toString(), "accepted")
    await M.GiftOrder.updateOne({ _id: order._id }, { $set: { proofPhotos: Array.from({ length: 5 }, () => new Types.ObjectId()) } })

    const jpeg = Buffer.from(await (await testPhoto(401)).arrayBuffer())
    const photo = () => ({ buffer: jpeg, contentType: "image/jpeg", kind: "photo" as const })
    const shop = { id: floraUserId, role: "vendor" as const }
    assert.equal(await winners([1, 2].map(() => media.addProof(shop, "gift", order._id.toString(), photo()))), 1)

    assert.equal((await M.GiftOrder.findById(order._id).lean())!.proofPhotos.length, 6)
    assert.equal(await M.Media.countDocuments({ subjectId: order._id }), 1, "the losing upload's record was removed")
    assert.equal(await mongoose.connection.db!.collection("media.files").countDocuments({ filename: `gift-${order._id}` }), 1, "and its file")
  })

  it("a slower rating recount doesn't overwrite a newer one", async () => {
    const booking = (await M.Booking.findOne({ customer: arbenId }).lean())!
    await M.Booking.updateOne({ _id: booking._id }, { $set: { status: "completed" } })
    // As if another review's recount, which saw more reviews, had already been written.
    await M.Vendor.updateOne({ _id: booking.vendor }, { $set: { ratingCount: 50, ratingAverage: 4.2 } })
    await orders.reviewBooking(arbenId, { bookingId: booking._id.toString(), rating: 1, comment: undefined })
    const vendor = (await M.Vendor.findById(booking.vendor).lean())!
    assert.equal(vendor.ratingCount, 50)
    assert.equal(vendor.ratingAverage, 4.2)
  })
})

describe("one open booking per provider slot (a database invariant)", () => {
  let offeringId: string
  let recipientId: string
  let vendorId: Types.ObjectId
  const day = (n: number, hourUtc = 12) => {
    const d = new Date()
    d.setUTCDate(d.getUTCDate() + n)
    d.setUTCHours(hourUtc, 0, 0, 0)
    return d
  }
  const request = (date: Date, timeSlot: "08:00–10:00" | "10:00–12:00" = "08:00–10:00") =>
    orders.requestBooking(arbenId, { offeringId, recipientId, date, timeSlot, notes: undefined })

  before(async () => {
    const offering = (await M.Offering.findOne({ active: true }).lean())!
    const provider = (await M.Vendor.findById(offering.vendor).lean())!
    offeringId = offering._id.toString()
    vendorId = provider._id
    recipientId = (await M.Recipient.findOne({ owner: arbenId, city: { $in: provider.serviceCities } }).lean())!._id.toString()
  })

  it("of five requests at once for the same slot, one gets it and only that one is charged", async () => {
    const date = day(20)
    const charges = () => M.Transaction.countDocuments({ subjectKind: "booking", type: "charge" })
    const before = await charges()
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => request(date)))
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
    for (const r of results) if (r.status === "rejected") assert.match(String(r.reason), /just taken/)
    assert.equal(await M.Booking.countDocuments({ vendor: vendorId, date, timeSlot: "08:00–10:00" }), 1)
    assert.equal(await charges(), before + 1, "nobody was charged for a slot they didn't get")
  })

  it("compares Kosovo days, so a date stored at another hour of the same day still clashes", async () => {
    const booked = await request(day(21))
    assert.equal(booked.date.getUTCHours(), 12, "stored at 12:00 UTC on the day")
    // 23:30 UTC the evening before is already that day in Kosovo.
    const lateEvening = new Date(day(21).getTime() - 12.5 * 3_600_000)
    await assert.rejects(request(lateEvening), /just taken/)
    // Another slot that day is free.
    await request(day(21), "10:00–12:00")
  })

  it("a cancelled, declined or unpaid booking frees the slot", async () => {
    const first = await request(day(22))
    await orders.updateBooking({ id: arbenId, role: "customer" }, first._id.toString(), "cancelled")
    const second = await request(day(22))
    await M.Booking.collection.updateOne({ _id: second._id }, { $set: { status: "payment_failed" } })
    await request(day(22))
  })

  it("is enforced by the database itself, not only by the service", async () => {
    const held = (await M.Booking.findOne({ vendor: vendorId, date: day(20), status: "requested" }).lean())!
    const { _id, reference, ...copy } = held
    void _id
    await assert.rejects(M.Booking.collection.insertOne({ ...copy, reference: `${reference}-COPY` }), { code: 11000 })
  })

  it("a booking can't move back into a slot someone else took meanwhile", async () => {
    const W = await import("../domain/workflow")
    const core = await import("./core")
    const first = await request(day(23))
    await M.Booking.collection.updateOne({ _id: first._id }, { $set: { status: "payment_failed" } })
    await request(day(23))
    const stale = (await M.Booking.findById(first._id).lean())!
    await assert.rejects(core.transition({ model: M.Booking, machine: W.bookingMachine, doc: stale, to: "requested", actor: "system" }), CONFLICT)
    assert.equal((await M.Booking.findById(first._id).lean())!.status, "payment_failed")
  })
})

describe("slots held by an interrupted booking are released from the ledger", () => {
  let holds: typeof import("./booking-holds")
  let offeringId: string
  let recipientId: string
  const day = (n: number) => {
    const d = new Date()
    d.setUTCDate(d.getUTCDate() + n)
    d.setUTCHours(12, 0, 0, 0)
    return d
  }
  const request = (date: Date) => orders.requestBooking(arbenId, { offeringId, recipientId, date, timeSlot: "08:00–10:00", notes: undefined })
  /** As if placement stopped right after creating the booking: still awaiting payment, created `minutes` ago. */
  const interrupt = (id: Types.ObjectId, minutes: number) =>
    M.Booking.collection.updateOne({ _id: id }, { $set: { status: "awaiting_payment", createdAt: new Date(Date.now() - minutes * 60_000) } })

  before(async () => {
    holds = await import("./booking-holds")
    const offering = (await M.Offering.findOne({ active: true }).lean())!
    const provider = (await M.Vendor.findById(offering.vendor).lean())!
    offeringId = offering._id.toString()
    recipientId = (await M.Recipient.findOne({ owner: arbenId, city: { $in: provider.serviceCities } }).lean())!._id.toString()
  })

  it("goes ahead when the charge succeeded, is released when it failed or was never recorded, and leaves fresh holds alone", async () => {
    const paid = await request(day(30))
    await interrupt(paid._id, 20)

    const declined = await request(day(31))
    await interrupt(declined._id, 20)
    await M.Transaction.updateOne({ subjectId: declined._id, type: "charge" }, { $set: { status: "failed", failureReason: "Card declined" } })

    const lost = await request(day(32))
    await interrupt(lost._id, 20)
    await M.Transaction.deleteMany({ subjectId: lost._id })

    const fresh = await request(day(33))
    await interrupt(fresh._id, 1)

    const summary = await holds.releaseAbandonedBookingHolds()
    assert.deepEqual(summary, { checked: 3, confirmed: 1, failed: 1, unknown: 1 })

    assert.equal((await M.Booking.findById(paid._id).lean())!.status, "requested")
    const failed = (await M.Booking.findById(declined._id).lean())!
    assert.equal(failed.status, "payment_failed")
    assert.equal(failed.events.at(-1)!.note, "Card declined")
    assert.equal((await M.Booking.findById(lost._id).lean())!.status, "payment_failed")
    assert.ok(await M.Notification.exists({ title: `Check payment for ${lost.reference}` }), "support checks the provider; nothing is refunded automatically")
    assert.equal(await M.Transaction.countDocuments({ subjectId: { $in: [declined._id, lost._id] }, type: "refund" }), 0)
    assert.equal((await M.Booking.findById(fresh._id).lean())!.status, "awaiting_payment")

    // The released slots can be booked again; the confirmed one can't.
    await request(day(31))
    await request(day(32))
    await assert.rejects(request(day(30)), /just taken/)
    assert.deepEqual(await holds.releaseAbandonedBookingHolds(), { checked: 0, confirmed: 0, failed: 0, unknown: 0 }, "nothing left to do on a second run")
  })
})
