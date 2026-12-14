import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { aggregateName, newEvent, paymentEventType, retryDelayMs } from "./outbox"

describe("event envelopes", () => {
  it("name order aggregates from their models", () => {
    assert.equal(aggregateName("GiftOrder"), "gift_order")
    assert.equal(aggregateName("Booking"), "booking")
    assert.equal(aggregateName("PaymentAttempt"), "payment_attempt")
  })

  it("get a unique id, version 1 and the time they happened", () => {
    const base = { type: "gift_order.paid", producer: "orders" as const, aggregate: { type: "gift_order", id: "a1" }, correlationId: "c1", data: {} }
    const a = newEvent(base)
    const b = newEvent(base)
    assert.match(a.id, /^evt_[a-f0-9]{32}$/)
    assert.notEqual(a.id, b.id)
    assert.equal(a.version, 1)
    assert.ok(a.occurredAt instanceof Date)
  })

  it("refuse a type that isn't aggregate.fact", () => {
    assert.throws(() => newEvent({ type: "Paid", producer: "orders", aggregate: { type: "x", id: "1" }, correlationId: "c", data: {} }))
  })

  it("name payment facts by kind and outcome", () => {
    assert.equal(paymentEventType({ type: "charge", status: "succeeded" }), "payment.succeeded")
    assert.equal(paymentEventType({ type: "refund", status: "failed" }), "refund.failed")
  })
})

describe("retryDelayMs", () => {
  it("doubles from a minute and stops at an hour", () => {
    const exact = () => 0.5
    assert.equal(retryDelayMs(1, exact), 60_000)
    assert.equal(retryDelayMs(2, exact), 120_000)
    assert.equal(retryDelayMs(4, exact), 480_000)
    assert.equal(retryDelayMs(20, exact), 3_600_000)
  })

  it("spreads retries by ±20%", () => {
    assert.equal(retryDelayMs(1, () => 0), 48_000)
    assert.equal(retryDelayMs(1, () => 1), 72_000)
  })
})
