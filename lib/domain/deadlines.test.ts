import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { acceptanceDeadline, kosovoTimeOn, paidAt } from "./deadlines"

// Delivery dates are stored at 12:00 UTC on the chosen day.
const delivery = (day: string) => new Date(`${day}T12:00:00Z`)

describe("kosovoTimeOn", () => {
  it("uses CET in winter and CEST in summer", () => {
    assert.equal(kosovoTimeOn(delivery("2026-12-15"), 10).toISOString(), "2026-12-15T09:00:00.000Z")
    assert.equal(kosovoTimeOn(delivery("2026-07-15"), 10).toISOString(), "2026-07-15T08:00:00.000Z")
  })

  it("handles the days the clocks change", () => {
    assert.equal(kosovoTimeOn(delivery("2026-03-29"), 10).toISOString(), "2026-03-29T08:00:00.000Z")
    assert.equal(kosovoTimeOn(delivery("2026-10-25"), 10).toISOString(), "2026-10-25T09:00:00.000Z")
  })
})

describe("acceptanceDeadline", () => {
  it("is 12 hours after payment when the delivery is days away", () => {
    const deadline = acceptanceDeadline({ paidAt: new Date("2026-12-10T08:00:00Z"), deliveryDate: delivery("2026-12-14") })
    assert.equal(deadline.toISOString(), "2026-12-10T20:00:00.000Z")
  })

  it("is 10:00 on the delivery day when that comes first", () => {
    // Paid 22:00 UTC the evening before: 12h later would be 10:00 UTC, but 10:00 Kosovo is 09:00 UTC.
    const deadline = acceptanceDeadline({ paidAt: new Date("2026-12-13T22:00:00Z"), deliveryDate: delivery("2026-12-14") })
    assert.equal(deadline.toISOString(), "2026-12-14T09:00:00.000Z")
  })
})

describe("paidAt", () => {
  it("prefers the placed event over the creation time", () => {
    const createdAt = new Date("2026-12-10T08:00:00Z")
    const placed = new Date("2026-12-10T08:00:03Z")
    assert.equal(paidAt({ createdAt, events: [{ status: "awaiting_payment", at: createdAt }, { status: "placed", at: placed }] }), placed)
    assert.equal(paidAt({ createdAt, events: [] }), createdAt)
  })
})
