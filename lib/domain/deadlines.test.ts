import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { acceptanceDeadline, confirmationWindowEnds, currentDeadline, kosovoDay, kosovoTimeOn, lastDeliveryDayPastCutoff, missedDeadline, paidAt } from "./deadlines"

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

describe("kosovoDay", () => {
  it("stores any instant as 12:00 UTC on its Kosovo calendar day", () => {
    assert.equal(kosovoDay(new Date("2026-12-14T12:00:00Z")).toISOString(), "2026-12-14T12:00:00.000Z")
    assert.equal(kosovoDay(new Date("2026-12-14T00:00:00Z")).toISOString(), "2026-12-14T12:00:00.000Z")
    assert.equal(kosovoDay(new Date("2026-12-14T22:59:00Z")).toISOString(), "2026-12-14T12:00:00.000Z")
  })

  it("moves to the next day at local midnight, in winter and summer", () => {
    assert.equal(kosovoDay(new Date("2026-12-31T23:30:00Z")).toISOString(), "2027-01-01T12:00:00.000Z")
    assert.equal(kosovoDay(new Date("2026-07-14T22:30:00Z")).toISOString(), "2026-07-15T12:00:00.000Z")
    assert.equal(kosovoDay(new Date("2026-07-14T21:30:00Z")).toISOString(), "2026-07-14T12:00:00.000Z")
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

describe("lastDeliveryDayPastCutoff", () => {
  it("is today from 10:00 Kosovo time, yesterday before it", () => {
    // 10:00 Kosovo in December is 09:00 UTC.
    assert.equal(lastDeliveryDayPastCutoff(10, new Date("2026-12-14T08:59:00Z")).toISOString(), "2026-12-13T12:00:00.000Z")
    assert.equal(lastDeliveryDayPastCutoff(10, new Date("2026-12-14T09:00:00Z")).toISOString(), "2026-12-14T12:00:00.000Z")
  })

  it("uses the Kosovo date, not the UTC date, around midnight", () => {
    // 23:30 UTC on the 14th is already 00:30 on the 15th in Kosovo, before that morning's cut-off.
    assert.equal(lastDeliveryDayPastCutoff(10, new Date("2026-12-14T23:30:00Z")).toISOString(), "2026-12-14T12:00:00.000Z")
  })
})

describe("paidAt", () => {
  it("prefers the placed event over the creation time", () => {
    const createdAt = new Date("2026-12-10T08:00:00Z")
    const placed = new Date("2026-12-10T08:00:03Z")
    assert.equal(paidAt({ createdAt, events: [{ status: "awaiting_payment", at: createdAt }, { status: "placed", at: placed }] }), placed)
    assert.equal(paidAt({ createdAt, events: [] }), createdAt)
  })

  it("reads the paid event on orders with separate payment and fulfilment", () => {
    const createdAt = new Date("2026-12-10T08:00:00Z")
    const paid = new Date("2026-12-10T08:00:02Z")
    assert.equal(paidAt({ createdAt, events: [{ status: "awaiting_payment", at: createdAt }, { status: "paid", at: paid }, { status: "pending_acceptance", at: paid }] }), paid)
  })
})

describe("currentDeadline and missedDeadline", () => {
  // Delivery on Mon 14 Dec 2026, paid days earlier: acceptance falls 12h after payment.
  const base = { deliveryDate: delivery("2026-12-14"), createdAt: new Date("2026-12-10T08:00:00Z"), events: [{ status: "paid", at: new Date("2026-12-10T08:00:00Z") }] }

  it("follows the step the shop is at", () => {
    assert.deepEqual(currentDeadline({ ...base, fulfilmentStatus: "pending_acceptance" }), { deadline: "acceptance", by: new Date("2026-12-10T20:00:00Z") })
    // 16:00 and 20:00 Kosovo time in December are 15:00 and 19:00 UTC.
    for (const step of ["accepted", "preparing", "ready"] as const) {
      assert.deepEqual(currentDeadline({ ...base, fulfilmentStatus: step }), { deadline: "dispatch", by: new Date("2026-12-14T15:00:00Z") })
    }
    assert.deepEqual(currentDeadline({ ...base, fulfilmentStatus: "dispatched" }), { deadline: "delivery", by: new Date("2026-12-14T19:00:00Z") })
  })

  it("has none once finished or already with support", () => {
    for (const step of ["delivered", "rejected", "cancelled", "exception", undefined] as const) {
      assert.equal(currentDeadline({ ...base, fulfilmentStatus: step }), null)
    }
  })

  it("is missed from the deadline itself, not a moment later", () => {
    const order = { ...base, fulfilmentStatus: "dispatched" as const }
    assert.equal(missedDeadline(order, new Date("2026-12-14T18:59:59Z")), null)
    assert.equal(missedDeadline(order, new Date("2026-12-14T19:00:00Z")), "delivery")
  })

  it("gives the family 48 hours after delivery to report a problem", () => {
    assert.equal(confirmationWindowEnds(new Date("2026-12-14T15:00:00Z")).toISOString(), "2026-12-16T15:00:00.000Z")
  })
})
