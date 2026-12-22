/**
 * Messages from the help page against a real (in-memory) MongoDB: who they're from, who's
 * told (and told again when telling fails), the rate limits, taking, answering, closing and
 * reopening them, alerts about overdue replies, how long they're kept, and the audit trail.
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

    const open = await support.listSupportMessages(admin, "waiting", "198.51.100.1")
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
    assert.ok(!(await support.listSupportMessages(admin, "waiting")).some((m) => m._id.toString() === id))
    assert.ok((await support.listSupportMessages(admin, "done")).some((m) => m._id.toString() === id))
    await assert.rejects(support.markSupportMessageDone(id, admin.id), /already done/)
  })

  const newAdmin = async (status: "active" | "disabled" = "active") =>
    (await M.User.create({ firstName: "Support", lastName: `Admin ${++n}`, email: `support-${n}@demo.test`, passwordHash: randomBytes(16).toString("hex"), role: "admin", status }))._id.toString()
  const newMessage = () => support.sendSupportMessage({ ...base, name: "Arta", email: "arta@example.com" }, { ip: ip() })
  const read = async (id: string) => (await M.SupportMessage.findById(id).lean())!
  const inView = async (view: "waiting" | "answered" | "mine" | "done", id: string, viewer = admin) => (await support.listSupportMessages(viewer, view)).find((m) => m._id.toString() === id)
  const noticesTo = (user: string) => M.Notification.countDocuments({ user, dedupeKey: { $regex: "^support-assigned:" } })

  it("goes from waiting to answered to done, stamped with who and when at each step", async () => {
    const id = await newMessage()
    const [replied, closed] = [new Date(Date.now() + 60_000), new Date(Date.now() + 120_000)]
    assert.ok(await inView("waiting", id))

    await support.markSupportMessageAnswered(id, admin.id, replied)
    const answered = await read(id)
    assert.equal(answered.status, "open", "still open, so the retention of open messages still covers it")
    assert.deepEqual(answered.respondedAt, replied)
    assert.equal(answered.respondedBy?.toString(), admin.id)
    assert.equal(answered.assignedTo?.toString(), admin.id, "whoever replied has it, when nobody had taken it")
    assert.equal(await inView("waiting", id), undefined)
    assert.equal((await inView("answered", id))?.responder?.id, admin.id)
    assert.ok(await inView("mine", id))
    await assert.rejects(support.markSupportMessageAnswered(id, admin.id), /already answered/)
    assert.deepEqual((await read(id)).respondedAt, replied, "the first reply's time stands")

    await support.markSupportMessageDone(id, admin.id, closed)
    assert.deepEqual((await inView("done", id))?.doneAt, closed)
    assert.equal(await inView("answered", id), undefined)
    assert.equal(await inView("mine", id), undefined)
  })

  it("replying to a message someone else has leaves it theirs", async () => {
    const [id, owner] = [await newMessage(), await newAdmin()]
    await support.assignSupportMessage(id, { from: null, to: owner, by: admin.id })
    await support.markSupportMessageAnswered(id, admin.id)
    const saved = await read(id)
    assert.equal(saved.assignedTo?.toString(), owner)
    assert.equal(saved.respondedBy?.toString(), admin.id)
  })

  it("of admins taking a message at once, exactly one gets it", async () => {
    const id = await newMessage()
    const admins = await Promise.all([newAdmin(), newAdmin(), newAdmin(), newAdmin()])
    const results = await Promise.allSettled(admins.map((a) => support.assignSupportMessage(id, { from: null, to: a, by: a })))
    const won = results.flatMap((r, i) => (r.status === "fulfilled" ? [admins[i]] : []))
    assert.equal(won.length, 1)
    assert.equal((await read(id)).assignedTo?.toString(), won[0])
    for (const r of results) if (r.status === "rejected") assert.match(String(r.reason), /changed since/)
  })

  it("tells a new owner once when someone else gives it to them, not when they take it themselves", async () => {
    const [id, first, second] = [await newMessage(), await newAdmin(), await newAdmin()]
    await support.assignSupportMessage(id, { from: null, to: first, by: first })
    assert.equal(await noticesTo(first), 0)
    await support.assignSupportMessage(id, { from: first, to: second, by: first })
    assert.equal(await noticesTo(second), 1)
    await assert.rejects(support.assignSupportMessage(id, { from: first, to: admin.id, by: admin.id }), /changed since/, "the page was out of date")

    await support.assignSupportMessage(id, { from: second, to: null, by: second })
    const saved = await read(id)
    assert.equal(saved.assignedTo, undefined)
    assert.equal(saved.assignedAt, undefined)
  })

  it("keeps the new owner when telling them fails, and tells them on a later try unless it moved on", async () => {
    const [kept, moved, owner] = [await newMessage(), await newMessage(), await newAdmin()]
    const failing = mock.method(M.Notification, "create", async () => {
      throw new Error("notifications are down")
    })
    try {
      for (const id of [kept, moved]) await support.assignSupportMessage(id, { from: null, to: owner, by: admin.id })
    } finally {
      failing.mock.restore()
    }
    assert.equal((await read(kept)).assignedTo?.toString(), owner)
    assert.equal(await noticesTo(owner), 0)
    await support.assignSupportMessage(moved, { from: owner, to: null, by: admin.id })

    const later = new Date(Date.now() + 2 * 60 * 60 * 1000)
    for (const id of [kept, moved]) {
      const event = (await M.OutboxEvent.findOne({ "aggregate.id": id, type: "support_message.assigned" }).lean())!
      assert.equal(event.status, "pending", "left to retry")
      assert.equal(await outbox.processOutboxEvent(event._id, { now: later }), "done")
    }
    assert.equal(await noticesTo(owner), 1, "only for the message that's still theirs")
  })

  it("can only be given to an active admin, and not once it's done", async () => {
    const id = await newMessage()
    await assert.rejects(support.assignSupportMessage(id, { from: null, to: await newCustomer(), by: admin.id }), /active account/)
    await assert.rejects(support.assignSupportMessage(id, { from: null, to: await newAdmin("disabled"), by: admin.id }), /active account/)
    await support.markSupportMessageDone(id, admin.id)
    await assert.rejects(support.assignSupportMessage(id, { from: null, to: admin.id, by: admin.id }), /changed since/)
    await assert.rejects(support.markSupportMessageAnswered(id, admin.id), /answered or done/)
  })

  it("shows when the owner's account has been disabled", async () => {
    const [id, owner] = [await newMessage(), await newAdmin()]
    await support.assignSupportMessage(id, { from: null, to: owner, by: admin.id })
    assert.equal((await inView("waiting", id))?.owner?.active, true)
    await M.User.updateOne({ _id: owner }, { $set: { status: "disabled" } })
    assert.equal((await inView("waiting", id))?.owner?.active, false)
  })

  it("reopens to where it was, unless it's older than open messages are kept", async () => {
    const [unanswered, answered, old] = [await newMessage(), await newMessage(), await newMessage()]
    await support.markSupportMessageAnswered(answered, admin.id)
    for (const id of [unanswered, answered, old]) await support.markSupportMessageDone(id, admin.id)
    for (const id of [unanswered, answered]) await support.reopenSupportMessage(id)
    assert.ok(await inView("waiting", unanswered))
    assert.ok(await inView("answered", answered))
    assert.equal((await read(answered)).doneAt, undefined, "or it would be deleted as a done one")

    await assert.rejects(support.reopenSupportMessage(answered), /can't be reopened/)
    await assert.rejects(support.reopenSupportMessage(old, new Date(Date.now() + SUPPORT_RETENTION_MS.open + 60_000)), /over a year ago/)
    assert.equal((await read(old)).status, "done")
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

describe("overdue replies", () => {
  const HOUR = 60 * 60 * 1000
  const noticesAbout = (id: string) => M.Notification.countDocuments({ dedupeKey: { $regex: `^support-overdue:${id}:` } })
  const admins = () => M.User.countDocuments({ role: "admin", status: "active" })
  const messageAbout = (topic: "order" | "account") => support.sendSupportMessage({ ...base, topic, name: "Arta", email: "arta@example.com" }, { ip: ip() })
  const in13Hours = () => new Date(Date.now() + 13 * HOUR)

  it("alerts every admin once, only about messages past their own target and still unanswered", async () => {
    const [order, account, answered, done] = [await messageAbout("order"), await messageAbout("account"), await messageAbout("order"), await messageAbout("order")]
    await support.markSupportMessageAnswered(answered, admin.id)
    await support.markSupportMessageDone(done, admin.id)

    const now = in13Hours()
    await Promise.all([support.escalateOverdueReplies(now), support.escalateOverdueReplies(now)])
    assert.deepEqual(await support.escalateOverdueReplies(now), { alerted: 0, failed: 0 }, "nothing left to alert about")
    assert.equal(await noticesAbout(order), await admins(), "once each, though two runs overlapped")
    for (const id of [account, answered, done]) assert.equal(await noticesAbout(id), 0)
  })

  it("tries again on the next run when an alert fails", async () => {
    const id = await messageAbout("order")
    const failing = mock.method(M.Notification, "create", async () => {
      throw new Error("notifications are down")
    })
    try {
      assert.ok((await support.escalateOverdueReplies(in13Hours())).failed >= 1)
    } finally {
      failing.mock.restore()
    }
    assert.equal((await M.SupportMessage.findById(id).lean())?.overdueAlertedAt, undefined)
    await support.escalateOverdueReplies(in13Hours())
    assert.equal(await noticesAbout(id), await admins())
  })
})
