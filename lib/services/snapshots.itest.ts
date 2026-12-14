/**
 * Order snapshots (roadmap task 14), against a real (in-memory) MongoDB: an order
 * keeps who, what, from whom and at what price it was placed for, whatever happens
 * to the shop, product or family member later, and those fields can't be changed
 * through Mongoose. Run with `npm run test:integration`.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let server: MongoMemoryServer
let arben: string

const inDays = (n: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("snapshot-tests"))
  await (await import("../seed")).seedDemoData()
  // The indexes production has (unique keys the services rely on), built before any test runs.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

/** A family member with vendor notes, in a city the given vendor serves. */
async function recipientFor(vendorId: Types.ObjectId) {
  const vendor = (await M.Vendor.findById(vendorId).lean())!
  return M.Recipient.create({
    owner: arben,
    fullName: `Test ${new Types.ObjectId().toString().slice(-6)}`,
    relationship: "other",
    phone: "+38344111222",
    city: vendor.serviceCities[0],
    addressLine: "Rruga A 1",
    notes: "Second floor, ring twice",
  })
}

describe("an order keeps what it was placed for", () => {
  it("gift orders: shop name, item details and recipient, including the notes for vendors", async () => {
    const product = (await M.Product.findOne({ active: true, description: { $exists: true } }).lean())!
    const recipient = await recipientFor(product.vendor)
    const vendor = (await M.Vendor.findById(product.vendor).lean())!
    const order = await orders.placeGiftOrder(arben, { productId: product._id.toString(), quantity: 2, recipientId: recipient._id.toString(), deliveryDate: inDays(3), message: "Hi" })

    assert.equal(order.vendorName, vendor.businessName)
    assert.deepEqual(order.items, [
      { product: product._id, name: product.name, category: product.category, description: product.description, unitPriceCents: product.priceCents, quantity: 2 },
    ])
    assert.equal(order.recipient.notes, "Second floor, ring twice")
    const before = await M.GiftOrder.findById(order._id).lean()

    // Everything the order was copied from changes afterwards.
    await M.Vendor.updateOne({ _id: vendor._id }, { $set: { businessName: "Renamed Shop" } })
    await M.Product.updateOne({ _id: product._id }, { $set: { name: "Renamed product", category: "other", description: "New text", priceCents: product.priceCents + 1000 } })
    await M.Recipient.updateOne({ _id: recipient._id }, { $set: { fullName: "Moved Away", addressLine: "Rruga B 2", phone: "+38344999999", notes: "Changed" } })

    const after = await M.GiftOrder.findById(order._id).lean()
    assert.deepEqual(
      { vendorName: after!.vendorName, items: after!.items, recipient: after!.recipient, totalCents: after!.totalCents },
      { vendorName: before!.vendorName, items: before!.items, recipient: before!.recipient, totalCents: before!.totalCents },
    )
    // Support's order list shows the name the order was placed with too.
    const { findGiftOrders } = await import("./admin-orders")
    const listed = await findGiftOrders({ view: "all", q: order.reference })
    assert.deepEqual(
      listed.orders.map((o) => o.vendorName),
      [vendor.businessName],
    )
    await M.Vendor.updateOne({ _id: vendor._id }, { $set: { businessName: vendor.businessName } })
  })

  it("bookings: provider name and service details", async () => {
    const offering = (await M.Offering.findOne({ active: true }).lean())!
    const recipient = await recipientFor(offering.vendor)
    const vendor = (await M.Vendor.findById(offering.vendor).lean())!
    const booking = await orders.requestBooking(arben, { offeringId: offering._id.toString(), recipientId: recipient._id.toString(), date: inDays(11), timeSlot: "08:00–10:00", notes: undefined })
    assert.equal(booking.vendorName, vendor.businessName)
    assert.equal(booking.offeringDescription, offering.description)
    assert.equal(booking.recipient.notes, "Second floor, ring twice")

    await M.Vendor.updateOne({ _id: vendor._id }, { $set: { businessName: "Renamed Provider" } })
    await M.Offering.updateOne({ _id: offering._id }, { $set: { title: "Renamed service", description: "New text", priceCents: 1 } })
    const after = (await M.Booking.findById(booking._id).lean())!
    assert.deepEqual([after.vendorName, after.offeringTitle, after.offeringDescription, after.priceCents], [vendor.businessName, offering.title, offering.description, offering.priceCents])
    await M.Vendor.updateOne({ _id: vendor._id }, { $set: { businessName: vendor.businessName } })
  })

  it("bills: the provider's name", async () => {
    const recipient = (await M.Recipient.findOne({ owner: arben }).lean())!
    const bill = await orders.payBill(arben, { recipientId: recipient._id.toString(), provider: "kesco", accountNumber: "1029384756", period: undefined, amount: 3000 })
    assert.equal(bill.providerName, "KESCO")
  })

  it("a recipient without notes leaves the notes out", async () => {
    const product = (await M.Product.findOne({ active: true }).lean())!
    const recipient = await recipientFor(product.vendor)
    await M.Recipient.updateOne({ _id: recipient._id }, { $unset: { notes: "" } })
    const order = await orders.placeGiftOrder(arben, { productId: product._id.toString(), quantity: 1, recipientId: recipient._id.toString(), deliveryDate: inDays(3), message: undefined })
    assert.equal("notes" in order.recipient, false)
  })
})

describe("snapshot fields can't be changed after the order is created", () => {
  async function anOrder() {
    const product = (await M.Product.findOne({ active: true }).lean())!
    const recipient = await recipientFor(product.vendor)
    return orders.placeGiftOrder(arben, { productId: product._id.toString(), quantity: 1, recipientId: recipient._id.toString(), deliveryDate: inDays(3), message: "Original" })
  }
  const frozen = (o: Record<string, unknown>) =>
    JSON.stringify([o.reference, o.customer, o.vendor, o.vendorName, o.recipient, o.items, o.subtotalCents, o.feeCents, o.totalCents, o.currency, o.feeRule, o.message, o.deliveryDate])

  it("ignores updateOne and findOneAndUpdate on them, whole or by nested path", async () => {
    const order = await anOrder()
    const before = frozen((await M.GiftOrder.findById(order._id).lean())!)
    const tamper = {
      $set: {
        totalCents: 1,
        subtotalCents: 1,
        feeCents: 0,
        currency: "EUR",
        vendorName: "Someone else",
        message: "Edited",
        deliveryDate: inDays(30),
        "recipient.addressLine": "Elsewhere",
        "recipient.notes": "Edited",
        "items.0.unitPriceCents": 1,
        "feeRule.basisPoints": 0,
      },
    }
    await M.GiftOrder.updateOne({ _id: order._id }, tamper)
    await M.GiftOrder.findOneAndUpdate({ _id: order._id }, { ...tamper, $push: { items: { product: new Types.ObjectId(), name: "Extra", unitPriceCents: 1, quantity: 1 } } })
    await M.GiftOrder.updateMany({ _id: order._id }, { $set: { recipient: { fullName: "x", city: "Prishtinë", addressLine: "x" }, items: [] } })
    assert.equal(frozen((await M.GiftOrder.findById(order._id).lean())!), before)
  })

  it("ignores changes made through a loaded document and save()", async () => {
    const order = await anOrder()
    const before = frozen((await M.GiftOrder.findById(order._id).lean())!)
    const doc = (await M.GiftOrder.findById(order._id))!
    doc.totalCents = 1
    doc.vendorName = "Someone else"
    doc.recipient.addressLine = "Elsewhere"
    doc.items[0].unitPriceCents = 1
    await doc.save()
    assert.equal(frozen((await M.GiftOrder.findById(order._id).lean())!), before)
  })

  it("still lets the order move through its statuses", async () => {
    const order = await anOrder()
    const updated = await orders.updateGiftOrder({ id: arben, role: "customer" }, order._id.toString(), "cancelled")
    assert.equal(updated.fulfilmentStatus, "cancelled")
    assert.equal(updated.paymentStatus, "refunded")
    assert.equal(updated.totalCents, order.totalCents)
  })
})
