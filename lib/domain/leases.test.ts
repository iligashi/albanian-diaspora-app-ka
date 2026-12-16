import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { clockFrom, holdLease } from "./leases"

describe("a worker's clock", () => {
  it("starts at the time it's given and moves on in real time", () => {
    let real = 1_000
    const clock = clockFrom(new Date("2026-12-14T12:00:00Z"), () => real)
    assert.equal(clock().toISOString(), "2026-12-14T12:00:00.000Z")
    real += 1_500
    assert.equal(clock().toISOString(), "2026-12-14T12:00:01.500Z")
  })
})

describe("holding a lease", () => {
  it("renews it every third of its length while the work runs, and never after", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] })
    let renewals = 0
    let finish!: () => void
    const held = holdLease({ ms: 600, of: "a test item", renew: async () => renewals++ }, () => new Promise<string>((resolve) => (finish = () => resolve("handled"))))
    t.mock.timers.tick(599)
    assert.equal(renewals, 2)
    t.mock.timers.tick(1)
    assert.equal(renewals, 3)
    finish()
    assert.equal(await held, "handled")
    t.mock.timers.tick(10_000)
    assert.equal(renewals, 3)
  })

  it("carries on when a renewal fails, and stops renewing when the work fails", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] })
    // Only this helper's own lines: other code may log meanwhile.
    const logged = t.mock.method(console, "error", () => {})
    const renewalErrors = () =>
      logged.mock.calls
        .map((call) => String(call.arguments[0]))
        // Node may print its own warnings through console.error too; only our lines are JSON.
        .filter((text) => text.startsWith("{"))
        .map((text) => JSON.parse(text) as Record<string, unknown>)
        .filter((line) => line.scope === "leases" && line.msg === "couldn't renew a lease" && line.of === "a test item").length
    let renewals = 0
    let fail!: (error: Error) => void
    const held = holdLease(
      {
        ms: 300,
        of: "a test item",
        renew: async () => {
          renewals++
          throw new Error("database unavailable")
        },
      },
      () => new Promise<never>((_, reject) => (fail = reject)),
    )
    t.mock.timers.tick(250)
    await new Promise(setImmediate)
    assert.ok(renewals >= 2, "renews again after a renewal failed")
    assert.equal(renewalErrors(), renewals, "each failed renewal is logged")
    fail(new Error("consumer failed"))
    await assert.rejects(held, /consumer failed/)
    const before = renewals
    t.mock.timers.tick(10_000)
    assert.equal(renewals, before, "none after the work failed")
  })
})
