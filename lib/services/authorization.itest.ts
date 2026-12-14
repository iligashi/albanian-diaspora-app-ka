/**
 * Cross-account access (roadmap task 10): every service that takes an id from the
 * browser must refuse ids that belong to someone else, and say "not found" rather
 * than "forbidden" so ids can't be probed. Run with `npm run test:integration`.
 * See docs/architecture/authorization-audit.md for the full inventory.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose, { Types } from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { money } from "../domain/money"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let vendorSvc: typeof import("./vendor")
let wallet: typeof import("./wallet")
let plans: typeof import("./plans")
let media: typeof import("./media")
let admin: typeof import("./admin")

let server: MongoMemoryServer
/** The customer whose things are being attacked, and an unrelated customer attacking them. */
let arben: { id: string; email: string }
let mallory: { id: string; email: string }
let adminId: string
/** The shop the order belongs to, and another approved gift shop. */
let flora: { vendorId: string; userId: string }
let dukagjini: { vendorId: string; userId: string }
let arbenRecipient: string
let arbenWallet: string
let order: { id: string; voiceNote: string }

const customer = (u: { id: string }) => ({ id: u.id, role: "customer" as const })
const shop = (v: { userId: string }) => ({ id: v.userId, role: "vendor" as const })
const NOT_FOUND = /not found|no longer available|saved family members|can review a booking once/i

function inDays(n: number) {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])], "door.jpg")

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  vendorSvc = await import("./vendor")
  wallet = await import("./wallet")
  plans = await import("./plans")
  media = await import("./media")
  admin = await import("./admin")
  const { seedDemoData } = await import("../seed")
  const { hashPassword } = await import("../auth/password")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("authorization-tests"))
  await seedDemoData()
  // The indexes production has (unique keys the services rely on), built before any test runs.
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))

  const a = (await M.User.findOne({ email: "arben@demo.test" }).lean())!
  arben = { id: a._id.toString(), email: a.email }
  const m = await M.User.create({ firstName: "Mallory", lastName: "Outsider", email: "mallory@demo.test", passwordHash: await hashPassword("not-used-1234"), role: "customer" })
  mallory = { id: m._id.toString(), email: m.email }
  adminId = (await M.User.findOne({ role: "admin" }).lean())!._id.toString()

  for (const [email, set] of [
    ["flora@demo.test", (v: typeof flora) => (flora = v)],
    ["dukagjini@demo.test", (v: typeof flora) => (dukagjini = v)],
  ] as const) {
    const user = (await M.User.findOne({ email }).lean())!
    const v = (await M.Vendor.findOne({ user: user._id }).lean())!
    set({ vendorId: v._id.toString(), userId: user._id.toString() })
  }

  arbenRecipient = (await M.Recipient.findOne({ owner: a._id, city: "Prishtinë" }).lean())!._id.toString()
  arbenWallet = (await M.Wallet.findOne({ kind: "family", owner: a._id }).lean())!._id.toString()

  const product = (await M.Product.findOne({ vendor: flora.vendorId }).lean())!
  const placed = await orders.placeGiftOrder(arben.id, { productId: product._id.toString(), quantity: 1, recipientId: arbenRecipient, deliveryDate: inDays(3), message: undefined })
  const voice = (await media.readUpload(new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0])], "note.webm"), "voice"))!
  const note = (await media.attachVoiceNote(arben.id, placed._id, voice))!
  order = { id: placed._id.toString(), voiceNote: note._id.toString() }
})

after(async () => {
  await mongoose.disconnect()
  await server?.stop()
})

describe("customers can't touch another customer's things", () => {
  it("can't order to someone else's family member", async () => {
    const product = (await M.Product.findOne({ vendor: flora.vendorId }).lean())!
    await assert.rejects(
      orders.placeGiftOrder(mallory.id, { productId: product._id.toString(), quantity: 1, recipientId: arbenRecipient, deliveryDate: inDays(3), message: undefined }),
      NOT_FOUND,
    )
    await assert.rejects(orders.payBill(mallory.id, { recipientId: arbenRecipient, provider: "kesco", accountNumber: "1029384756", period: undefined, amount: 2000 }), NOT_FOUND)
  })

  it("can't edit or delete someone else's family member", async () => {
    const form = { fullName: "Renamed", city: "Prishtinë" as const, addressLine: "Somewhere 1", relationship: "other" as const }
    await assert.rejects(orders.saveRecipient(mallory.id, form as never, { id: arbenRecipient, version: 0 }), NOT_FOUND)
    await assert.rejects(orders.deleteRecipient(mallory.id, arbenRecipient), NOT_FOUND)
    assert.ok(await M.Recipient.exists({ _id: arbenRecipient, fullName: { $ne: "Renamed" } }))
  })

  it("can't cancel someone else's order, and gets the same answer as for a missing one", async () => {
    const theirs = await orders.updateGiftOrder(customer(mallory), order.id, "cancelled").catch((e: Error) => e.message)
    const missing = await orders.updateGiftOrder(customer(mallory), new Types.ObjectId().toString(), "cancelled").catch((e: Error) => e.message)
    assert.equal(theirs, "Not found.")
    assert.equal(missing, theirs)
    assert.equal((await M.GiftOrder.findById(order.id).lean())!.fulfilmentStatus, "pending_acceptance")
  })

  it("can't open the voice note or photos on someone else's order", async () => {
    assert.equal(await media.openMedia(customer(mallory), order.voiceNote), null)
    assert.ok(await media.openMedia(customer(arben), order.voiceNote), "the owner can")
  })

  it("can't review someone else's booking", async () => {
    const booking = await M.Booking.findOne({ customer: arben.id }).lean()
    assert.ok(booking, "the seed has a booking for Arben")
    await assert.rejects(orders.reviewBooking(mallory.id, { bookingId: booking!._id.toString(), rating: 1, comment: "x" }), NOT_FOUND)
  })

  it("can't pause or cancel someone else's plan", async () => {
    const plan = await plans.createPlan(arben.id, {
      kind: "bill",
      title: "Water for Mom",
      recipientId: arbenRecipient,
      interval: "monthly",
      payWith: "card",
      firstOccurrence: new Date(),
      bill: { provider: "kru-prishtina", accountNumber: "W-1", amountCents: 1000 },
    })
    await assert.rejects(plans.setPlanStatus(mallory.id, plan._id.toString(), "cancelled"), NOT_FOUND)
    assert.equal((await M.Plan.findById(plan._id).lean())!.status, "active")
  })

  it("can't see, top up, invite to, leave or spend from a wallet they aren't in", async () => {
    await assert.rejects(wallet.memberWallet(mallory.id, arbenWallet), NOT_FOUND)
    await assert.rejects(wallet.topUp(mallory.id, arbenWallet, money(1000)), NOT_FOUND)
    await assert.rejects(wallet.inviteToWallet(mallory.id, arbenWallet, "someone@demo.test"), NOT_FOUND)
    await assert.rejects(wallet.leaveWallet(mallory.id, arbenWallet), NOT_FOUND)
    const before = (await M.Wallet.findById(arbenWallet).lean())!.balanceCents
    const debit = await wallet.debitWallet(arbenWallet, mallory.id, money(100), { kind: "gift", id: new Types.ObjectId(), description: "x" })
    assert.equal(debit.ok, false)
    assert.equal((await M.Wallet.findById(arbenWallet).lean())!.balanceCents, before)
  })

  it("can't accept an invitation sent to someone else", async () => {
    await wallet.inviteToWallet(arben.id, arbenWallet, "cousin@demo.test")
    const invite = (await M.WalletInvite.findOne({ wallet: arbenWallet, email: "cousin@demo.test" }).lean())!
    await assert.rejects(wallet.respondToInvite({ id: mallory.id, email: mallory.email }, invite._id.toString(), true), NOT_FOUND)
    assert.ok(!(await M.Wallet.exists({ _id: arbenWallet, "members.user": mallory.id })))
  })
})

describe("shops can't touch another shop's orders or catalogue", () => {
  it("can't move another shop's order", async () => {
    await assert.rejects(orders.updateGiftOrder(shop(dukagjini), order.id, "accepted"), { message: "Not found." })
    assert.equal((await M.GiftOrder.findById(order.id).lean())!.fulfilmentStatus, "pending_acceptance")
  })

  it("can't add photos to, or open media on, another shop's order", async () => {
    await orders.updateGiftOrder(shop(flora), order.id, "accepted")
    const photo = (await media.readUpload(jpeg(), "photo"))!
    await assert.rejects(media.addProof(shop(dukagjini), "gift", order.id, photo), NOT_FOUND)
    assert.equal(await media.openMedia(shop(dukagjini), order.voiceNote), null)
  })

  it("can't edit another shop's product", async () => {
    const product = (await M.Product.findOne({ vendor: flora.vendorId }).lean())!
    await assert.rejects(
      vendorSvc.saveProduct(dukagjini.userId, { name: "Hijacked", category: "flowers", price: 1, description: "x", active: false }, { id: product._id.toString(), version: product.version ?? 0 }),
      NOT_FOUND,
    )
    assert.equal((await M.Product.findById(product._id).lean())!.name, product.name)
  })

  it("customers can't act as a shop on their own order", async () => {
    await assert.rejects(media.addProof(customer(arben), "gift", order.id, (await media.readUpload(jpeg(), "photo"))!), /Only the provider/)
  })
})

describe("suspended shops", () => {
  it("keep read access to their own order's media but can't act on it", async () => {
    await admin.setVendorStatus(adminId, flora.vendorId, "suspended", "Paperwork expired")
    try {
      assert.ok(await media.openMedia(shop(flora), order.voiceNote), "still sees its own order's media")
      await assert.rejects(orders.updateGiftOrder(shop(flora), order.id, "preparing"), /suspended/)
    } finally {
      await admin.setVendorStatus(adminId, flora.vendorId, "approved")
    }
  })
})

describe("admin accountability", () => {
  it("records which admin changed a shop's or an account's status", async () => {
    await admin.setVendorStatus(adminId, dukagjini.vendorId, "suspended", "Checking licence")
    await admin.setVendorStatus(adminId, dukagjini.vendorId, "approved")
    const v = (await M.Vendor.findById(dukagjini.vendorId).lean())!
    assert.equal(v.statusChangedBy?.toString(), adminId)
    assert.ok(v.statusChangedAt)

    await admin.setUserStatus(adminId, mallory.id, "disabled")
    const u = (await M.User.findById(mallory.id).lean())!
    assert.equal(u.status, "disabled")
    assert.equal(u.statusChangedBy?.toString(), adminId)
  })

  it("won't let an admin disable themselves", async () => {
    await assert.rejects(admin.setUserStatus(adminId, adminId, "disabled"), /your own account/)
  })
})
