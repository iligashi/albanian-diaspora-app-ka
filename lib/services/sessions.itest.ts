/**
 * Server-side sessions (DC-013) against a real (in-memory) MongoDB: they end when signed out,
 * when the password changes elsewhere, when an admin signs someone out or disables them, and
 * when they expire. Run with `npm run test:integration`.
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let sessions: typeof import("./sessions")
let admin: typeof import("./admin")
let server: MongoMemoryServer
let arben: string
let adminId: string

before(async () => {
  M = await import("../models")
  sessions = await import("./sessions")
  admin = await import("./admin")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("sessions-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  arben = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id.toString()
  adminId = (await M.User.findOne({ email: "admin@demo.test" }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

const minutes = (from: Date, m: number) => new Date(from.getTime() + m * 60_000)

describe("sessions", () => {
  it("are open until they expire, and only for their own user", async () => {
    const now = new Date()
    const sid = await sessions.startSession(arben, "Mozilla/5.0 (Windows NT 10.0) Chrome/131.0", now)
    assert.equal(await sessions.isSessionOpen(sid, arben, now), true)
    assert.equal(await sessions.isSessionOpen(sid, adminId, now), false, "someone else's session id")
    assert.equal(await sessions.isSessionOpen("not-an-id", arben, now), false)
    assert.equal(await sessions.isSessionOpen(sid, arben, minutes(now, 7 * 24 * 60 + 1)), false, "expired")
  })

  it("refresh lastSeenAt at most every five minutes", async () => {
    const now = new Date()
    const sid = await sessions.startSession(arben, null, now)
    await sessions.isSessionOpen(sid, arben, minutes(now, 4))
    assert.deepEqual((await M.Session.findById(sid).lean())!.lastSeenAt, now)
    await sessions.isSessionOpen(sid, arben, minutes(now, 6))
    assert.deepEqual((await M.Session.findById(sid).lean())!.lastSeenAt, minutes(now, 6))
  })

  it("signing out everywhere else keeps this one", async () => {
    await M.Session.deleteMany({ user: arben })
    const here = await sessions.startSession(arben, null)
    const phone = await sessions.startSession(arben, null)
    const laptop = await sessions.startSession(arben, null)
    assert.equal(await sessions.endUserSessions(arben, "signed_out_elsewhere", { keep: here }), 2)
    assert.equal(await sessions.isSessionOpen(here, arben), true)
    assert.equal(await sessions.isSessionOpen(phone, arben), false)
    assert.equal(await sessions.isSessionOpen(laptop, arben), false)
    assert.deepEqual((await sessions.openSessions(arben)).map((s) => s.id), [here])
    const ended = await M.Session.findById(phone).lean()
    assert.equal(ended?.revokedReason, "signed_out_elsewhere")
    assert.ok(ended?.revokedAt)
  })

  it("a person can end only their own sessions", async () => {
    const theirs = await sessions.startSession(adminId, null)
    await assert.rejects(sessions.endOwnSession(arben, theirs), /wasn't found/)
    assert.equal(await sessions.isSessionOpen(theirs, adminId), true)
    const mine = await sessions.startSession(arben, null)
    await sessions.endOwnSession(arben, mine)
    assert.equal(await sessions.isSessionOpen(mine, arben), false)
    await assert.rejects(sessions.endOwnSession(arben, mine), /ended already/)
  })

  it("ending an ended session keeps its first reason", async () => {
    const sid = await sessions.startSession(arben, null)
    await sessions.endSession(sid, "signed_out")
    await sessions.endSession(sid, "signed_out_by_admin")
    assert.equal((await M.Session.findById(sid).lean())!.revokedReason, "signed_out")
  })

  it("disabling an account ends its sessions, and enabling it again doesn't revive them", async () => {
    const sid = await sessions.startSession(arben, null)
    await admin.setUserStatus(adminId, arben, "disabled")
    assert.equal(await sessions.isSessionOpen(sid, arben), false)
    assert.equal((await M.Session.findById(sid).lean())!.revokedReason, "account_disabled")
    await admin.setUserStatus(adminId, arben, "active")
    assert.equal(await sessions.isSessionOpen(sid, arben), false)
  })

  it("an admin signs someone out everywhere, but keeps their own current session when it's themselves", async () => {
    const theirs = await sessions.startSession(arben, null)
    assert.ok((await admin.signOutEverywhere({ id: adminId, sessionId: "x" }, arben)) >= 1)
    assert.equal(await sessions.isSessionOpen(theirs, arben), false)
    const mine = await sessions.startSession(adminId, null)
    const other = await sessions.startSession(adminId, null)
    await admin.signOutEverywhere({ id: adminId, sessionId: mine }, adminId)
    assert.equal(await sessions.isSessionOpen(mine, adminId), true)
    assert.equal(await sessions.isSessionOpen(other, adminId), false)
    await assert.rejects(admin.signOutEverywhere({ id: adminId, sessionId: mine }, new mongoose.Types.ObjectId().toString()), /User not found/)
  })

  it("keeps a short user agent", async () => {
    const sid = await sessions.startSession(arben, "x".repeat(500))
    assert.equal((await M.Session.findById(sid).lean())!.userAgent?.length, 200)
  })
})

describe("admin sessions", () => {
  it("end after 12 hours; other people's last 7 days", async () => {
    const start = new Date()
    const later = (hours: number) => new Date(start.getTime() + hours * 60 * 60 * 1000)
    const admins = await sessions.startSession(adminId, null, start, { role: "admin" })
    const customers = await sessions.startSession(arben, null, start, { role: "customer" })
    assert.ok(await sessions.isSessionOpen(admins, adminId, later(11)))
    assert.equal(await sessions.isSessionOpen(admins, adminId, later(12)), false)
    assert.ok(await sessions.isSessionOpen(customers, arben, later(6 * 24)))
  })
})
