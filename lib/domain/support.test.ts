import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { describeWait, isReplyOverdue, SUPPORT_REPLY_TARGET_HOURS, SUPPORT_TOPICS } from "./support"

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

describe("isReplyOverdue", () => {
  const createdAt = new Date("2026-01-01T00:00:00Z")
  const waiting = { status: "open", topic: "order", createdAt }
  const after = (hours: number) => new Date(createdAt.getTime() + hours * 60 * 60 * 1000)

  it("from each topic's own target on", () => {
    for (const topic of SUPPORT_TOPICS) {
      const target = SUPPORT_REPLY_TARGET_HOURS[topic]
      assert.equal(isReplyOverdue({ ...waiting, topic }, after(target - 0.01)), false, topic)
      assert.equal(isReplyOverdue({ ...waiting, topic }, after(target)), true, topic)
    }
  })

  it("never once answered or done", () => {
    assert.equal(isReplyOverdue({ ...waiting, respondedAt: after(100) }, after(200)), false)
    assert.equal(isReplyOverdue({ ...waiting, status: "done" }, after(200)), false)
  })
})
