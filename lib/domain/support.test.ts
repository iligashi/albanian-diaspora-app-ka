import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { describeWait } from "./support"

describe("describeWait", () => {
  const from = new Date("2026-01-01T00:00:00Z")
  const after = (hours: number) => describeWait(from, new Date(from.getTime() + hours * 60 * 60 * 1000))

  it("rounds down to hours, then to days from two days on", () => {
    assert.equal(after(0), "under an hour")
    assert.equal(after(0.99), "under an hour")
    assert.equal(after(1), "1 hour")
    assert.equal(after(47.9), "47 hours")
    assert.equal(after(48), "2 days")
    assert.equal(after(71), "2 days")
  })
})
