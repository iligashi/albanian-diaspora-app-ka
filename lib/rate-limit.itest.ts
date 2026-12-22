/**
 * Rate limits kept in MongoDB (DC-013) against a real (in-memory) database: every server
 * counts the same attempts, counting is atomic, windows end, and keys aren't stored as given.
 * Run with `npm run test:integration`.
 */
import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("./models")
let limits: typeof import("./rate-limit")
let server: MongoMemoryServer

const MINUTE = 60_000
const at = (ms: number) => new Date(Date.UTC(2026, 11, 16, 12) + ms)

before(async () => {
  M = await import("./models")
  limits = await import("./rate-limit")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("rate-limit-tests"))
  await M.RateLimit.syncIndexes()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

beforeEach(async () => {
  await M.RateLimit.deleteMany({})
})

describe("rate limits", () => {
  it("allows the limit, refuses the next, and says when to come back", async () => {
    for (let i = 0; i < 3; i++) assert.deepEqual(await limits.rateLimit("login:a", 3, 15 * MINUTE, at(i * MINUTE)), { ok: true, retryAfterSeconds: 0 })
    assert.deepEqual(await limits.rateLimit("login:a", 3, 15 * MINUTE, at(5 * MINUTE)), { ok: false, retryAfterSeconds: 10 * 60 })
  })

  it("a new window starts once the last one is over", async () => {
    for (let i = 0; i < 4; i++) await limits.rateLimit("login:a", 3, 15 * MINUTE, at(0))
    assert.equal((await limits.rateLimit("login:a", 3, 15 * MINUTE, at(15 * MINUTE - 1))).ok, false)
    assert.equal((await limits.rateLimit("login:a", 3, 15 * MINUTE, at(15 * MINUTE))).ok, true)
    const [window] = await M.RateLimit.find().lean()
    assert.equal(window.count, 1)
    assert.equal(window.resetAt.getTime(), at(30 * MINUTE).getTime())
  })

  it("counts every attempt exactly once, even all at once from several servers", async () => {
    // Fresh copies of the module stand in for separate servers; they share only the database.
    const servers = await Promise.all(Array.from({ length: 3 }, (_, i) => import(`./rate-limit?server=${i}`) as Promise<typeof import("./rate-limit")>))
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => servers[i % 3].rateLimit("mfa:someone", 10, 15 * MINUTE, at(0))))
    assert.equal(results.filter((r) => r.ok).length, 10)
    assert.equal((await M.RateLimit.findOne().lean())!.count, 30)
  })

  it("keys are counted separately", async () => {
    for (let i = 0; i < 3; i++) await limits.rateLimit("login:a", 2, 15 * MINUTE, at(0))
    assert.equal((await limits.rateLimit("login:a", 2, 15 * MINUTE, at(0))).ok, false)
    assert.equal((await limits.rateLimit("login:b", 2, 15 * MINUTE, at(0))).ok, true)
  })

  it("stores a keyed hash, never the email or address, and MongoDB removes ended windows", async () => {
    await limits.rateLimit("login:203.0.113.7:arben@demo.test", 8, 15 * MINUTE, at(0))
    const [window] = await M.RateLimit.find().lean()
    assert.match(window._id, /^login:[A-Za-z0-9_-]{43}$/)
    assert.ok(!window._id.includes("arben") && !window._id.includes("203.0.113.7"))
    const ttl = (await M.RateLimit.collection.indexes()).find((ix) => ix.key.resetAt === 1)
    assert.equal(ttl?.expireAfterSeconds, 0)
  })

  it("enforceRateLimit turns a refusal into the caller's message, in minutes", async () => {
    await limits.enforceRateLimit("register:x", 1, 60 * MINUTE, () => "unused", at(0))
    await assert.rejects(limits.enforceRateLimit("register:x", 1, 60 * MINUTE, (m) => `wait ${m} minutes`, at(30 * MINUTE + 1)), /^AppError: wait 30 minutes$/)
  })

  it("a forgiven attempt doesn't count, and an ended window isn't brought back", async () => {
    for (let i = 0; i < 6; i++) {
      assert.equal((await limits.rateLimit("mfa-day:a", 2, 15 * MINUTE, at(0))).ok, true)
      await limits.forgiveAttempt("mfa-day:a", at(0))
    }
    await limits.rateLimit("mfa-day:a", 2, 15 * MINUTE, at(0))
    await limits.forgiveAttempt("mfa-day:a", at(16 * MINUTE))
    assert.equal((await M.RateLimit.findOne().lean())!.count, 1)
    await limits.forgiveAttempt("mfa-day:never-tried", at(0))
    assert.equal(await M.RateLimit.countDocuments(), 1)
  })

  it("addresses in one IPv6 network count as one; IPv4 addresses count singly", () => {
    const one = "2001:db8:1:2::/64"
    for (const ip of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:eeee:dddd:cccc", "2001:db8:1:2:3::"]) assert.equal(limits.networkOf(ip), one, ip)
    assert.notEqual(limits.networkOf("2001:db8:1:3::1"), one)
    assert.equal(limits.networkOf("::1"), "0:0:0:0::/64")
    assert.equal(limits.networkOf("fe80::1%eth0"), "fe80:0:0:0::/64")
    assert.equal(limits.networkOf("::ffff:203.0.113.7"), "203.0.113.7")
    for (const ip of ["203.0.113.7", "local", "not:an:address"]) assert.equal(limits.networkOf(ip), ip)
  })
})
