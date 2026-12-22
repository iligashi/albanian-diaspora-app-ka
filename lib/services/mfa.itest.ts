/**
 * Two-step sign-in (DC-013) against a real (in-memory) MongoDB: setting it up, codes that
 * work once, recovery codes, turning it off, and admin resets. Run with `npm run test:integration`.
 */
import { randomBytes } from "node:crypto"
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import { base32Decode, hotp, totpStep } from "../auth/totp"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let mfa: typeof import("./mfa")
let sessions: typeof import("./sessions")
let resetEnvForTests: typeof import("../env").resetEnvForTests
let server: MongoMemoryServer
let adminId: string

before(async () => {
  M = await import("../models")
  mfa = await import("./mfa")
  sessions = await import("./sessions")
  ;({ resetEnvForTests } = await import("../env"))
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("mfa-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  adminId = (await M.User.findOne({ email: "admin@demo.test" }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

let n = 0
const newUser = async (role: "customer" | "admin" = "customer") =>
  (await M.User.create({ firstName: "Mfa", lastName: `Tester ${++n}`, email: `mfa-${n}@demo.test`, passwordHash: randomBytes(16).toString("hex"), role }))._id.toString()
const codeAt = (secret: string, at: Date, offsetSteps = 0) => hotp(base32Decode(secret), totpStep(at) + offsetSteps)
const later = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000)

/** A user with two-step sign-in on; returns its secret, recovery codes and the session it was set up in. */
async function enrolled(role: "customer" | "admin" = "customer", at = new Date()) {
  const id = await newUser(role)
  const sid = await sessions.startSession(id, null, at)
  const { secret } = await mfa.beginMfaSetup(id, at)
  const codes = await mfa.confirmMfaSetup(id, sid, codeAt(secret, at), at)
  return { id, sid, secret, codes }
}

function inEnv(appEnv: string | undefined, work: () => Promise<void>) {
  return async () => {
    const before = process.env.APP_ENV
    if (appEnv === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = appEnv
    resetEnvForTests()
    try {
      await work()
    } finally {
      if (before === undefined) delete process.env.APP_ENV
      else process.env.APP_ENV = before
      resetEnvForTests()
    }
  }
}

describe("setting up two-step sign-in", () => {
  it("needs a code from the app, then stores the secret encrypted and gives ten recovery codes", async () => {
    const now = new Date()
    const id = await newUser()
    const here = await sessions.startSession(id, null, now)
    const elsewhere = await sessions.startSession(id, null, now)
    const { secret, uri, qr } = await mfa.beginMfaSetup(id, now)
    assert.match(uri, /^otpauth:\/\/totp\/DiasporaConnect%3Amfa-\d+%40demo\.test\?secret=/)
    assert.ok(qr.size > 0 && qr.path.startsWith("M4 4h7"), "comes with a QR code of the same link")
    assert.equal((await mfa.mfaStatus(id)).enabled, false, "nothing changes before a code confirms it")

    await assert.rejects(mfa.confirmMfaSetup(id, here, "000000", now), /didn't match/)
    const codes = await mfa.confirmMfaSetup(id, here, codeAt(secret, now), now)
    assert.equal(codes.length, 10)

    const stored = await M.User.findById(id).select("+mfa.secret +mfa.recoveryCodes +mfa.pendingSecret").lean()
    assert.ok(stored?.mfa?.enabledAt)
    assert.ok(stored?.mfa?.secret && !stored.mfa.secret.includes(secret), "the secret is encrypted")
    assert.ok(stored?.mfa?.recoveryCodes?.every((h) => !codes.some((c) => h.includes(c))), "recovery codes are hashed")
    assert.equal(stored?.mfa?.pendingSecret, undefined)
    assert.equal((await mfa.mfaStatus(id)).recoveryCodesLeft, 10)

    const session = await sessions.getOpenSession(here, id)
    assert.ok(session?.mfaVerifiedAt, "this session counts as verified")
    assert.equal(await sessions.isSessionOpen(elsewhere, id), false, "sessions signed in without a code end")
  })

  it("expires an unconfirmed setup after 30 minutes", async () => {
    const now = new Date()
    const id = await newUser()
    const sid = await sessions.startSession(id, null, now)
    const { secret } = await mfa.beginMfaSetup(id, now)
    const late = later(now, 31 * 60)
    await assert.rejects(mfa.confirmMfaSetup(id, sid, codeAt(secret, late), late), /expired/)
  })

  it("can't be started again while on", async () => {
    const { id } = await enrolled()
    await assert.rejects(mfa.beginMfaSetup(id), /already on/)
  })
})

describe("codes", () => {
  it("an app code works once, and an older one never after a newer one", async () => {
    const t0 = new Date()
    const { id, secret } = await enrolled("customer", t0)
    const t1 = later(t0, 60)
    assert.equal(await mfa.spendMfaCode(id, codeAt(secret, t1), t1), "app")
    await assert.rejects(mfa.spendMfaCode(id, codeAt(secret, t1), t1), /didn't work/, "the same code again")
    await assert.rejects(mfa.spendMfaCode(id, codeAt(secret, t1, -1), t1), /didn't work/, "the previous step's code")
    const t2 = later(t1, 30)
    assert.equal(await mfa.spendMfaCode(id, codeAt(secret, t2), t2), "app")
  })

  it("the same code sent twice at once passes once", async () => {
    const t0 = new Date()
    const { id, secret } = await enrolled("customer", t0)
    const t1 = later(t0, 60)
    const results = await Promise.allSettled([mfa.spendMfaCode(id, codeAt(secret, t1), t1), mfa.spendMfaCode(id, codeAt(secret, t1), t1)])
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
  })

  it("a recovery code works once, however it's typed, and tells the person", async () => {
    const { id, codes } = await enrolled()
    assert.equal(await mfa.spendMfaCode(id, ` ${codes[3].toLowerCase().replace("-", " ")} `), "recovery")
    await assert.rejects(mfa.spendMfaCode(id, codes[3]), /didn't work/)
    assert.equal((await mfa.mfaStatus(id)).recoveryCodesLeft, 9)
    assert.equal(await M.Notification.countDocuments({ user: id, title: "A recovery code was used" }), 1)
  })

  it("stops after ten tries", async () => {
    const { id } = await enrolled()
    for (let i = 0; i < 9; i++) await assert.rejects(mfa.spendMfaCode(id, "111111"), /didn't work/)
    await assert.rejects(mfa.spendMfaCode(id, "111111"), /Too many codes/)
  })

  it("wrong ones are limited per day too, right ones aren't, and the owner is warned once", async () => {
    const { id, codes } = await enrolled()
    const start = Date.UTC(2027, 0, 5, 0, 1)
    const at = (window: number) => new Date(start + window * 16 * 60_000)
    // A right code in between isn't counted against the day.
    assert.equal(await mfa.spendMfaCode(id, codes[0], at(0)), "recovery")
    for (let i = 0; i < 50; i++) await assert.rejects(mfa.spendMfaCode(id, "wrong-code-x", at(1 + Math.floor(i / 10))), /didn't work/, `try ${i}`)
    await assert.rejects(mfa.spendMfaCode(id, codes[1], at(6)), /Too many wrong codes today/)
    await assert.rejects(mfa.spendMfaCode(id, codes[1], at(7)), /Too many wrong codes today/)
    assert.equal(await M.Notification.countDocuments({ user: id, title: "Many two-step codes were tried" }), 1)
    assert.equal(await mfa.spendMfaCode(id, codes[1], new Date(start + 25 * 60 * 60_000)), "recovery", "the next day")
  })

  it("the day's wrong ones are cleared by a password change or an admin's reset", async () => {
    const { hashPassword } = await import("../auth/password")
    const { changePassword } = await import("./password")
    const start = Date.now()
    const useUpTheDay = async (id: string) => {
      for (let i = 0; i < 50; i++) await assert.rejects(mfa.spendMfaCode(id, "wrong-code-x", new Date(start + (1 + Math.floor(i / 10)) * 16 * 60_000)), /didn't work/)
    }
    const at = new Date(start + 7 * 16 * 60_000)
    const { id, sid, codes } = await enrolled()
    await M.User.updateOne({ _id: id }, { $set: { passwordHash: await hashPassword("old-password-123") } })
    await useUpTheDay(id)
    await assert.rejects(mfa.spendMfaCode(id, codes[0], at), /Too many wrong codes today/)
    await changePassword(id, sid, "old-password-123", "new-password-456")
    assert.equal(await mfa.spendMfaCode(id, codes[0], at), "recovery")

    const { id: locked } = await enrolled()
    await useUpTheDay(locked)
    await mfa.resetMfa(await newUser("admin"), locked)
    const again = new Date(start + 8 * 16 * 60_000)
    const { secret } = await mfa.beginMfaSetup(locked, again)
    const fresh = await mfa.confirmMfaSetup(locked, await sessions.startSession(locked, null, again), codeAt(secret, again), again)
    assert.equal(await mfa.spendMfaCode(locked, fresh[0], again), "recovery")
  })

  it("aren't accepted for an account without two-step sign-in", async () => {
    await assert.rejects(mfa.spendMfaCode(await newUser(), "123456"), /isn't on/)
  })

  it("new recovery codes replace the old ones", async () => {
    const { id, sid, codes } = await enrolled()
    const fresh = await mfa.regenerateRecoveryCodes(id, sid, codes[0])
    await assert.rejects(mfa.spendMfaCode(id, codes[1]), /didn't work/)
    assert.equal(await mfa.spendMfaCode(id, fresh[0]), "recovery")
  })
})

describe("turning it off", () => {
  it("a customer can, with a code", async () => {
    const { id, codes } = await enrolled()
    await assert.rejects(mfa.disableMfa(id, "000000"), /didn't work/)
    await mfa.disableMfa(id, codes[0])
    assert.equal((await mfa.mfaStatus(id)).enabled, false)
    const stored = await M.User.findById(id).select("+mfa.secret +mfa.recoveryCodes").lean()
    assert.equal(stored?.mfa?.secret, undefined)
  })

  it(
    "an admin can't where it's required",
    inEnv("staging", async () => {
      const { id, codes } = await enrolled("admin")
      await assert.rejects(mfa.disableMfa(id, codes[0]), /Admins must keep/)
      assert.equal((await mfa.mfaStatus(id)).enabled, true)
    }),
  )

  it("another admin can reset it for a lost phone, which signs the person out", async () => {
    const { id, sid } = await enrolled()
    await assert.rejects(mfa.resetMfa(id, id), /Another admin/)
    await mfa.resetMfa(adminId, id)
    assert.equal((await mfa.mfaStatus(id)).enabled, false)
    assert.equal(await sessions.isSessionOpen(sid, id), false)
    assert.equal(await M.Notification.countDocuments({ user: id, title: "Two-step sign-in was reset" }), 1)
    await assert.rejects(mfa.resetMfa(adminId, id), /isn't on/)
  })
})

describe("confirming it's you (step-up)", () => {
  it("records the code on the session", async () => {
    const t0 = new Date()
    const { id, secret } = await enrolled("customer", t0)
    const sid = await sessions.startSession(id, null, t0)
    assert.equal((await sessions.getOpenSession(sid, id))?.stepUpAt, null)
    const t1 = later(t0, 60)
    await mfa.confirmIdentity(id, sid, codeAt(secret, t1), t1)
    assert.deepEqual((await sessions.getOpenSession(sid, id, t1))?.stepUpAt, t1)
  })

  it(
    "admins need it everywhere but development",
    inEnv("staging", async () => {
      assert.equal(mfa.adminMfaRequired(), true)
      process.env.APP_ENV = "development"
      resetEnvForTests()
      assert.equal(mfa.adminMfaRequired(), false)
    }),
  )
})

describe("changes to how someone signs in are announced", () => {
  const titles = async (user: string) => (await M.Notification.find({ user }).sort({ createdAt: 1 }).lean()).map((n) => n.title)

  it("to the person: turned on, new codes, turned off", async () => {
    const { id, sid, codes } = await enrolled()
    const fresh = await mfa.regenerateRecoveryCodes(id, sid, codes[0])
    await mfa.disableMfa(id, fresh[0])
    const seen = await titles(id)
    for (const title of ["Two-step sign-in was turned on", "New recovery codes were made", "Two-step sign-in was turned off"]) assert.ok(seen.includes(title), title)
  })

  it("to every admin, when an admin's two-step sign-in is reset or account disabled", async () => {
    const [adminId, bystander] = [await newUser("admin"), await newUser("admin")]
    const { id: target } = await enrolled("admin")
    const { id: customer } = await enrolled()
    await mfa.resetMfa(adminId, customer)
    assert.deepEqual(await titles(bystander), [], "a customer's reset isn't their business")
    await mfa.resetMfa(adminId, target)
    const { setUserStatus } = await import("./admin")
    await setUserStatus(adminId, target, "disabled")
    assert.deepEqual((await titles(bystander)).sort(), ["An admin account was disabled", "An admin's two-step sign-in was reset"])
  })
})
