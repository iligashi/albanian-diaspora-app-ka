import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { change, dayKey, deliveredOnTime, fillDays, median, parsePeriod, periods, rate, summarisePaidOrders } from "./metrics"

describe("metrics arithmetic", () => {
  it("rates and changes are null when there's nothing to divide by", () => {
    assert.equal(rate(3, 4), 0.75)
    assert.equal(rate(0, 0), null)
    assert.equal(change(15, 10), 0.5)
    assert.equal(change(5, 10), -0.5)
    assert.equal(change(5, 0), null)
  })

  it("median of odd and even counts, ignoring non-numbers", () => {
    assert.equal(median([5, 1, 3]), 3)
    assert.equal(median([4, 1, 3, 2]), 2.5)
    assert.equal(median([NaN, 2, Infinity]), 2)
    assert.equal(median([]), null)
  })

  it("only 7, 30 or 90 days; anything else is 30", () => {
    assert.equal(parsePeriod("7"), 7)
    assert.equal(parsePeriod("90"), 90)
    assert.equal(parsePeriod("365"), 30)
    assert.equal(parsePeriod(undefined), 30)
    assert.equal(parsePeriod("7; drop"), 30)
  })

  it("the previous period is the same length, just before", () => {
    const now = new Date("2026-12-16T12:00:00Z")
    const { current, previous } = periods(7, now)
    assert.equal(current.from.toISOString(), "2026-12-09T12:00:00.000Z")
    assert.equal(previous.from.toISOString(), "2026-12-02T12:00:00.000Z")
    assert.equal(previous.to.getTime(), current.from.getTime())
  })
})

describe("days in Kosovo time", () => {
  it("a late-evening UTC time is already the next day in Prishtina", () => {
    assert.equal(dayKey(new Date("2026-12-16T23:30:00Z"), "Europe/Belgrade"), "2026-12-17")
    assert.equal(dayKey(new Date("2026-07-16T22:30:00Z"), "Europe/Belgrade"), "2026-07-17")
  })

  it("fills every day, quiet ones with zeros, across a daylight-saving change", () => {
    const byDay = new Map([["2026-03-29", { placed: 2 }]])
    const days = fillDays(new Date("2026-03-27T10:00:00Z"), new Date("2026-03-31T10:00:00Z"), "Europe/Belgrade", byDay, { placed: 0 })
    assert.deepEqual(
      days.map((d) => [d.day, d.values.placed]),
      [
        ["2026-03-27", 0],
        ["2026-03-28", 0],
        ["2026-03-29", 2],
        ["2026-03-30", 0],
        ["2026-03-31", 0],
      ],
    )
  })
})

describe("delivered on time", () => {
  const due = (day: string) => new Date(`${day}T12:00:00Z`)
  it("by 20:00 Prishtina on the delivery day, in winter (UTC+1) and summer (UTC+2)", () => {
    assert.equal(deliveredOnTime({ deliveryDate: due("2026-12-16"), deliveredAt: new Date("2026-12-16T19:00:00Z") }), true)
    assert.equal(deliveredOnTime({ deliveryDate: due("2026-12-16"), deliveredAt: new Date("2026-12-16T19:00:01Z") }), false)
    assert.equal(deliveredOnTime({ deliveryDate: due("2026-07-16"), deliveredAt: new Date("2026-07-16T18:00:00Z") }), true)
    assert.equal(deliveredOnTime({ deliveryDate: due("2026-07-16"), deliveredAt: new Date("2026-07-16T18:30:00Z") }), false)
  })
  it("unknown without a delivery time", () => {
    assert.equal(deliveredOnTime({ deliveryDate: due("2026-12-16") }), null)
  })
})

describe("summarising paid orders", () => {
  const base = { deliveryDate: new Date("2026-12-16T12:00:00Z"), paidAt: new Date("2026-12-15T08:00:00Z") }
  it("on time among deliveries with a known time; shops by orders under their latest name; repeat customers", () => {
    const s = summarisePaidOrders([
      { ...base, customer: "a", vendor: "v1", vendorName: "Old", delivered: true, deliveredAt: new Date("2026-12-16T10:00:00Z") },
      { ...base, customer: "a", vendor: "v1", vendorName: "New", delivered: true, deliveredAt: new Date("2026-12-17T10:00:00Z") },
      { ...base, customer: "b", vendor: "v2", delivered: true },
      { ...base, customer: "c", vendor: "v2", delivered: false },
      { ...base, customer: "d", vendor: "v3", delivered: false },
    ])
    assert.deepEqual([s.deliveredOnTime, s.deliveredTimed, s.onTime], [1, 2, 1 / 2])
    assert.deepEqual(
      s.topShops.map((x) => [x.id, x.name, x.orders, x.delivered, x.onTime]),
      [
        ["v1", "New", 2, 2, 1 / 2],
        ["v2", "Unnamed shop", 2, 1, null],
        ["v3", "Unnamed shop", 1, 0, null],
      ],
    )
    assert.deepEqual(s.customers, { active: 4, repeat: 1 })
    assert.equal(s.hoursToDeliver, (26 + 50) / 2)
  })
})
