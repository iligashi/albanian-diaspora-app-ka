/**
 * Messages from the help page against a real (in-memory) MongoDB: who they're from, who's
 * told (and told again when telling fails), the rate limits, marking them done, how long
 * they're kept, and the audit trail of reading them.
 * Run with `npm run test:integration`.
 */
import { randomBytes } from "node:crypto"
import { after, before, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { SUPPORT_LIMIT, SUPPORT_RETENTION_MS } from "../domain/support"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let support: typeof import("./support")
let outbox: typeof import("./outbox")
let server: MongoMemoryServer
let admin: { id: string; role: "admin" }

before(async () => {
  M = await import("../models")
  support = await import("./support")
  outbox = await import("./outbox")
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

  it("keeps the message when telling admins fails, and tells them on a later try", async () => {
    const userId = await newCustomer()
    const failing = mock.method(M.Notification, "create", async () => {
      throw new Error("notifications are down")
    })
    let id: string
    try {
      id = await support.sendSupportMessage(base, { userId, ip: ip() })
    } finally {
      failing.mock.restore()
    }
    assert.equal((await M.SupportMessage.findById(id).lean())?.status, "open", "the message is stored all the same")
    assert.equal(await M.Notification.countDocuments({ dedupeKey: { $regex: `^support(-received)?:${id}` } }), 0)

    const event = (await M.OutboxEvent.findOne({ "aggregate.id": id }).lean())!
    assert.equal(event.type, "support_message.received")
    assert.equal(event.status, "pending", "left to retry")
    assert.equal(event.attempts, 1)
    assert.match(event.lastError ?? "", /notifications are down/)
    assert.deepEqual(event.data, { topic: "order" }, "no personal details in the event")

    assert.equal(await outbox.processOutboxEvent(event._id, { now: new Date(Date.now() + 2 * 60 * 60 * 1000) }), "done")
    const admins = await M.User.countDocuments({ role: "admin", status: "active" })
    assert.equal(await M.Notification.countDocuments({ dedupeKey: { $regex: `^support:${id}:` } }), admins)
    assert.equal(await M.Notification.countDocuments({ user: userId, dedupeKey: `support-received:${id}` }), 1)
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

  it("deletes done messages a year after they're done, and open ones a year after they're sent", async () => {
    const indexes = await M.SupportMessage.collection.indexes()
    const done = indexes.find((i) => i.key.doneAt === 1)
    assert.equal(done?.expireAfterSeconds, SUPPORT_RETENTION_MS.done / 1000)
    assert.equal(SUPPORT_RETENTION_MS.done, 365 * 24 * 60 * 60 * 1000)

    const open = indexes.find((i) => i.key.createdAt === 1 && Object.keys(i.key).length === 1)
    assert.equal(open?.expireAfterSeconds, SUPPORT_RETENTION_MS.open / 1000)
    assert.equal(SUPPORT_RETENTION_MS.open, 365 * 24 * 60 * 60 * 1000)
    assert.deepEqual(open?.partialFilterExpression, { status: "open" }, "only open ones: done ones are kept a year from being done")
  })
})
