/**
 * Messages from the help page against a real (in-memory) MongoDB: who they're from, who's
 * told, the rate limits, marking them done, and the audit trail of reading them.
 * Run with `npm run test:integration`.
 */
import { randomBytes } from "node:crypto"
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { SUPPORT_LIMIT } from "../domain/support"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let support: typeof import("./support")
let server: MongoMemoryServer
let admin: { id: string; role: "admin" }

before(async () => {
  M = await import("../models")
  support = await import("./support")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("support-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  admin = { id: (await M.User.findOne({ email: "admin@demo.test" }).lean())!._id.toString(), role: "admin" }
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

let n = 0
/** A fresh address per test, so the per-address limit of one test doesn't spill into the next. */
const ip = () => `203.0.113.${++n}`
const newCustomer = async () =>
  (await M.User.create({ firstName: "Help", lastName: `Seeker ${++n}`, email: `help-${n}@demo.test`, passwordHash: randomBytes(16).toString("hex"), role: "customer" }))._id.toString()
const base = { topic: "order" as const, message: "My gift hasn't arrived yet, can you check?" }

describe("sending", () => {
  it("a signed-in sender is named from their account, not the form, and every admin is told", async () => {
    const userId = await newCustomer()
    const id = await support.sendSupportMessage({ ...base, reference: "GF-ABC123", name: "Someone Else", email: "spoof@example.com" }, { userId, ip: ip() })

    const saved = (await M.SupportMessage.findById(id).lean())!
    const user = (await M.User.findById(userId).lean())!
    assert.equal(saved.email, user.email)
    assert.equal(saved.name, `${user.firstName} ${user.lastName}`)
    assert.equal(saved.user?.toString(), userId)
    assert.equal(saved.status, "open")

    const admins = await M.User.find({ role: "admin", status: "active" }).select("_id").lean()
    assert.equal(await M.Notification.countDocuments({ dedupeKey: { $regex: `^support:${id}:` } }), admins.length)
    assert.equal(await M.Notification.countDocuments({ user: userId, dedupeKey: `support-received:${id}` }), 1, "the sender is told it arrived")
  })

  it("a signed-out sender must give a name and email to reply to", async () => {
    await assert.rejects(support.sendSupportMessage(base, { ip: ip() }), /name and email/)
    const id = await support.sendSupportMessage({ ...base, name: "Drita", email: "drita@example.com" }, { ip: ip() })
    const saved = (await M.SupportMessage.findById(id).lean())!
    assert.equal(saved.user, undefined)
    assert.equal(saved.email, "drita@example.com")
  })

  it("stops after the hourly limit per address, and per account from any address", async () => {
    const from = ip()
    for (let i = 0; i < SUPPORT_LIMIT.perIp; i++) await support.sendSupportMessage({ ...base, name: "Flood", email: "flood@example.com" }, { ip: from })
    const before = await M.SupportMessage.countDocuments()
    await assert.rejects(support.sendSupportMessage({ ...base, name: "Flood", email: "flood@example.com" }, { ip: from }), /several messages/)
    assert.equal(await M.SupportMessage.countDocuments(), before, "nothing saved once over the limit")

    const userId = await newCustomer()
    for (let i = 0; i < SUPPORT_LIMIT.perAccount; i++) await support.sendSupportMessage(base, { userId, ip: ip() })
    await assert.rejects(support.sendSupportMessage(base, { userId, ip: ip() }), /several messages/)
  })
})

describe("handling", () => {
  it("lists open messages oldest first, records that they were read, and marks them done once", async () => {
    const id = await support.sendSupportMessage({ ...base, name: "Arta", email: "arta@example.com" }, { ip: ip() })
    const seqBefore = (await M.AuditEvent.findOne().sort({ seq: -1 }).lean())?.seq ?? 0

    const open = await support.openSupportMessages(admin, "198.51.100.1")
    assert.ok(open.some((m) => m._id.toString() === id))
    const times = open.map((m) => m.createdAt.getTime())
    assert.deepEqual(times, [...times].sort((a, b) => a - b))
    const view = await M.AuditEvent.findOne({ seq: { $gt: seqBefore }, action: "support.list" }).lean()
    assert.equal(view?.outcome, "viewed")

    await support.markSupportMessageDone(id, admin.id)
    const done = (await M.SupportMessage.findById(id).lean())!
    assert.equal(done.status, "done")
    assert.ok(done.doneAt)
    assert.equal(done.doneBy?.toString(), admin.id)
    assert.ok(!(await support.openSupportMessages(admin)).some((m) => m._id.toString() === id))
    await assert.rejects(support.markSupportMessageDone(id, admin.id), /already done/)
  })

  it("deletes done messages a year after they're done, and never open ones", async () => {
    const indexes = await M.SupportMessage.collection.indexes()
    const ttl = indexes.find((i) => i.key.doneAt === 1)
    assert.equal(ttl?.expireAfterSeconds, 365 * 24 * 60 * 60)
  })
})
