import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  add,
  clamp,
  compare,
  CURRENCY_CODES,
  equals,
  format,
  isCurrency,
  money,
  MoneyError,
  negate,
  parse,
  percentage,
  subtract,
  sum,
  times,
  toDecimalString,
  zero,
  type Currency,
} from "./money"

const eur = (amount: number) => money(amount, "EUR")
/** A currency that isn't supported, to prove mixing is refused. */
const OTHER = "CHF" as Currency

describe("money()", () => {
  it("holds whole minor units and its currency", () => {
    assert.deepEqual(eur(3599), { amount: 3599, currency: "EUR" })
    assert.ok(Object.isFrozen(eur(1)))
  })

  it("refuses fractions, NaN, infinities and unsafe integers", () => {
    for (const bad of [0.5, 35.99, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 2]) {
      assert.throws(() => eur(bad), MoneyError, String(bad))
    }
  })

  it("refuses currencies the platform doesn't support", () => {
    assert.throws(() => money(100, OTHER), MoneyError)
    assert.equal(isCurrency("EUR"), true)
    assert.equal(isCurrency("toString"), false)
    assert.deepEqual(CURRENCY_CODES, ["EUR"])
  })

  it("normalises negative zero", () => {
    assert.ok(Object.is(subtract(eur(5), eur(5)).amount, 0))
    assert.ok(Object.is(negate(zero()).amount, 0))
  })
})

describe("arithmetic", () => {
  it("adds, subtracts, sums and multiplies exactly", () => {
    assert.deepEqual(add(eur(3500), eur(99)), eur(3599))
    assert.deepEqual(subtract(eur(1000), eur(1001)), eur(-1))
    assert.deepEqual(sum([eur(10), eur(20), eur(30)]), eur(60))
    assert.deepEqual(sum([], "EUR"), zero("EUR"))
    assert.deepEqual(times(eur(3500), 3), eur(10_500))
    // The classic float trap: 0.1 + 0.2 in euros.
    assert.deepEqual(add(eur(10), eur(20)), eur(30))
  })

  it("never mixes currencies", () => {
    const other = { amount: 100, currency: OTHER } as const
    assert.throws(() => add(eur(1), other), /Can't combine EUR and CHF/)
    assert.throws(() => subtract(eur(1), other), MoneyError)
    assert.throws(() => compare(eur(1), other), MoneyError)
    assert.throws(() => sum([eur(1), other]), MoneyError)
    assert.equal(equals(eur(100), other), false)
  })

  it("only multiplies by whole numbers", () => {
    assert.throws(() => times(eur(100), 1.5), MoneyError)
  })
})

describe("percentage()", () => {
  it("rounds half away from zero with integer maths", () => {
    assert.deepEqual(percentage(eur(10_000), 250), eur(250))
    assert.deepEqual(percentage(eur(4020), 250), eur(101)) // 100.5 → 101
    assert.deepEqual(percentage(eur(4019), 250), eur(100)) // 100.475 → 100
    assert.deepEqual(percentage(eur(-4020), 250), eur(-101))
    assert.deepEqual(percentage(eur(1), 4999), eur(0))
    assert.deepEqual(percentage(eur(1), 5000), eur(1))
  })

  it("matches exact half-up rounding over a wide range", () => {
    for (let amount = 0; amount <= 50_000; amount += 7) {
      const exactTimes10k = amount * 250
      const expected = Math.floor(exactTimes10k / 10_000) + (exactTimes10k % 10_000 >= 5_000 ? 1 : 0)
      assert.equal(percentage(eur(amount), 250).amount, expected, String(amount))
    }
  })

  it("refuses inputs that could lose precision", () => {
    assert.throws(() => percentage(eur(100), 2.5), MoneyError)
    assert.throws(() => percentage(eur(Number.MAX_SAFE_INTEGER), 250), MoneyError)
  })
})

describe("comparison and clamp", () => {
  it("compares and clamps within the same currency", () => {
    assert.equal(compare(eur(1), eur(2)), -1)
    assert.equal(compare(eur(2), eur(2)), 0)
    assert.deepEqual(clamp(eur(50), eur(99), eur(999)), eur(99))
    assert.deepEqual(clamp(eur(5000), eur(99), eur(999)), eur(999))
    assert.deepEqual(clamp(eur(500), eur(99), eur(999)), eur(500))
    assert.throws(() => clamp(eur(1), eur(10), eur(5)), MoneyError)
  })
})

describe("parse()", () => {
  it("accepts whole and decimal amounts with a dot or a comma", () => {
    assert.deepEqual(parse("12"), eur(1200))
    assert.deepEqual(parse("12.5"), eur(1250))
    assert.deepEqual(parse("12,05"), eur(1205))
    assert.deepEqual(parse(" 0.99 "), eur(99))
    assert.deepEqual(parse(7), eur(700))
  })

  it("rejects anything ambiguous instead of guessing", () => {
    for (const bad of ["", "abc", "-5", "1.234", "1e3", "12.", ".", "1,000.00", "1 000", "99999999999999999"]) {
      assert.equal(parse(bad), null, bad)
    }
  })
})

describe("display", () => {
  it("formats for people and for form inputs", () => {
    assert.equal(format(eur(3599)), "€35.99")
    assert.equal(format(eur(-250)), "-€2.50")
    assert.equal(toDecimalString(eur(3500)), "35.00")
    assert.equal(toDecimalString(eur(5)), "0.05")
    assert.equal(toDecimalString(eur(-1205)), "-12.05")
  })

  it("round-trips through the form representation", () => {
    for (const amount of [0, 1, 99, 100, 3599, 123_456_789]) {
      assert.deepEqual(parse(toDecimalString(eur(amount))), eur(amount))
    }
  })
})
