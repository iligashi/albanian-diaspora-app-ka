/**
 * Scheduled-job runs are recorded step by step against a real (in-memory) MongoDB: a failing
 * step doesn't stop independent steps, skips the steps that depend on it, and alerts support
 * once a day per step. Run with `npm run test:integration`.
 */
import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let jobs: typeof import("./job-runs")
let server: MongoMemoryServer

before(async () => {
  M = await import("../models")
  jobs = await import("./job-runs")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("job-runs-tests"))
  await (await import("../seed")).seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

beforeEach(async () => {
  await M.JobRun.deleteMany({})
  await M.Notification.deleteMany({ title: /^Scheduled job step failed/ })
})

const quietly = async <T>(work: () => Promise<T>) => {
  const logged = console.error
  console.error = () => {}
  try {
    return await work()
  } finally {
    console.error = logged
  }
}
const at = (iso: string) => () => new Date(iso)

describe("runJob", () => {
  it("records a clean run with each step's result", async () => {
    const order: string[] = []
    const result = await jobs.runJob("daily", [
      { name: "a", run: async () => (order.push("a"), { done: 1 }) },
      { name: "b", run: async () => (order.push("b"), "fine"), after: ["a"] },
    ])
    assert.equal(result.ok, true)
    assert.deepEqual(order, ["a", "b"])
    const run = await M.JobRun.findOne({ job: "daily" }).lean()
    assert.equal(run?.status, "ok")
    assert.ok(run?.finishedAt)
    assert.deepEqual(
      run?.steps.map((s) => [s.name, s.outcome, s.result]),
      [
        ["a", "ok", { done: 1 }],
        ["b", "ok", "fine"],
      ],
    )
  })

  it("keeps going past a failed step, skips its dependents and alerts every admin once", async () => {
    const ran: string[] = []
    const admins = await M.User.countDocuments({ role: "admin", status: "active" })
    assert.ok(admins > 0)
    const result = await quietly(() =>
      jobs.runJob("daily", [
        { name: "payments", run: async () => { throw new Error("connection reset\nat stack line") } },
        { name: "outbox", run: async () => void ran.push("outbox"), after: ["payments"] },
        { name: "bookingHolds", run: async () => void ran.push("bookingHolds"), after: ["outbox"] },
        { name: "reminders", run: async () => void ran.push("reminders") },
      ]),
    )
    assert.equal(result.ok, false)
    assert.deepEqual(ran, ["reminders"], "dependents are skipped, independent steps still run")
    const run = await M.JobRun.findOne({ job: "daily" }).lean()
    assert.equal(run?.status, "failed")
    assert.deepEqual(
      run?.steps.map((s) => [s.name, s.outcome, s.error ?? null]),
      [
        ["payments", "failed", "connection reset"],
        ["outbox", "skipped", "Skipped: payments didn't succeed"],
        ["bookingHolds", "skipped", "Skipped: outbox didn't succeed"],
        ["reminders", "ok", null],
      ],
    )
    assert.equal(await M.Notification.countDocuments({ title: "Scheduled job step failed: payments" }), admins)
    assert.equal(await M.Notification.countDocuments({ title: /^Scheduled job step failed: (outbox|bookingHolds)/ }), 0, "skipped steps aren't alerted")
  })

  it("alerts a step failing all day once, and again the next day", async () => {
    const admins = await M.User.countDocuments({ role: "admin", status: "active" })
    const failing = [{ name: "deadlines", run: async () => { throw new Error("boom") } }]
    await quietly(async () => {
      await jobs.runJob("daily", failing, at("2026-12-15T01:00:00Z"))
      await jobs.runJob("daily", failing, at("2026-12-15T02:00:00Z"))
      await jobs.runJob("daily", failing, at("2026-12-15T23:00:00Z"))
    })
    assert.equal(await M.Notification.countDocuments({ title: "Scheduled job step failed: deadlines" }), admins)
    await quietly(() => jobs.runJob("daily", failing, at("2026-12-16T01:00:00Z")))
    assert.equal(await M.Notification.countDocuments({ title: "Scheduled job step failed: deadlines" }), 2 * admins)
  })
})

describe("jobHealth", () => {
  it("is never before the first run, ok after a clean one, then late when runs stop", async () => {
    assert.equal((await jobs.jobHealth("daily", 60)).state, "never")
    await jobs.runJob("daily", [{ name: "a", run: async () => 1 }], at("2026-12-15T10:00:00Z"))
    const soon = await jobs.jobHealth("daily", 60, new Date("2026-12-15T11:00:00Z"))
    assert.equal(soon.state, "ok")
    assert.deepEqual(soon.lastStartedAt, new Date("2026-12-15T10:00:00Z"))
    assert.equal((await jobs.jobHealth("daily", 60, new Date("2026-12-15T13:00:00Z"))).state, "late")
  })

  it("is failing and names the steps after a run with a failure", async () => {
    await quietly(() =>
      jobs.runJob("daily", [
        { name: "a", run: async () => { throw new Error("nope") } },
        { name: "b", run: async () => 1, after: ["a"] },
      ]),
    )
    const health = await jobs.jobHealth("daily", 60)
    assert.equal(health.state, "failing")
    assert.deepEqual(health.problems, [
      { name: "a", outcome: "failed", error: "nope" },
      { name: "b", outcome: "skipped", error: "Skipped: a didn't succeed" },
    ])
  })

  it("reads only its own job", async () => {
    await jobs.runJob("other", [{ name: "a", run: async () => 1 }])
    assert.equal((await jobs.jobHealth("daily", 60)).state, "never")
  })
})
