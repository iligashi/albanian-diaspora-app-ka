import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { change, dayKey, fillDays, median, parsePeriod, periods, rate } from "./metrics"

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
