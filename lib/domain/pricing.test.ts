import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { money, MoneyError, type Currency } from "./money"
import { FEE_POLICY, MAX_GIFT_QUANTITY, previewQuantity, quote, quoteBill, quoteBooking, quoteGift, serviceFee } from "./pricing"

const eur = (cents: number) => money(cents, "EUR")
const amounts = (q: ReturnType<typeof quote>) => [q.subtotal.amount, q.fee.amount, q.total.amount]

describe("serviceFee", () => {
  it("is 2.5% of the subtotal between €0.99 and €9.99", () => {
    const table: Array<[subtotal: number, fee: number]> = [
      [0, 99],
      [1, 99],
      [3960, 99], // 2.5% = 99.0: exactly the minimum
      [3999, 100], // 99.975 rounds up
      [4020, 101], // 100.5: half rounds up
      [10_000, 250],
      [39_940, 999], // 998.5: half rounds up onto the maximum
      [39_960, 999],
      [1_000_000, 999],
    ]
    for (const [subtotal, fee] of table) assert.equal(serviceFee(eur(subtotal)).amount, fee, `subtotal ${subtotal}`)
  })

  it("matches the formula it replaced for every subtotal up to €500", () => {
    for (let subtotal = 0; subtotal <= 50_000; subtotal++) {
      const legacy = Math.min(999, Math.max(99, Math.round(subtotal * 0.025)))
      assert.equal(serviceFee(eur(subtotal)).amount, legacy, `subtotal ${subtotal}`)
    }
  })
})

describe("quote", () => {
  it("prices each line, then adds the fee to the subtotal", () => {
    const q = quote([
      { label: "Roses", unitPrice: eur(5750), quantity: 2 },
      { label: "Card", unitPrice: eur(300), quantity: 1 },
    ])
    assert.deepEqual(
      q.lines.map((l) => l.amount.amount),
      [11_500, 300],
    )
    assert.deepEqual(amounts(q), [11_800, 295, 12_095])
    assert.equal(q.total.currency, "EUR")
  })

  it("records the fee rule it used", () => {
    assert.deepEqual(quote([{ label: "x", unitPrice: eur(1000), quantity: 1 }]).feeRule, {
      version: FEE_POLICY.version,
      basisPoints: 250,
      minimumCents: 99,
      maximumCents: 999,
    })
  })

  it("is frozen, so a caller can't edit a quote after it is made", () => {
    const q = quote([{ label: "x", unitPrice: eur(1000), quantity: 1 }])
    assert.ok(Object.isFrozen(q) && Object.isFrozen(q.lines) && Object.isFrozen(q.lines[0]))
  })

  it("refuses empty quotes, bad quantities, negative prices and mixed currencies", () => {
    assert.throws(() => quote([]), MoneyError)
    for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => quote([{ label: "x", unitPrice: eur(100), quantity }]), MoneyError, `quantity ${quantity}`)
    }
    assert.throws(() => quote([{ label: "x", unitPrice: eur(-100), quantity: 1 }]), MoneyError)
    const chf = Object.freeze({ amount: 100, currency: "CHF" as Currency })
    assert.throws(
      () =>
        quote([
          { label: "a", unitPrice: eur(100), quantity: 1 },
          { label: "b", unitPrice: chf, quantity: 1 },
        ]),
      MoneyError,
    )
  })
})

describe("order quotes", () => {
  it("a gift is quantity × unit price, up to the per-order maximum", () => {
    const roses = { name: "Red roses", unitPrice: eur(5750) }
    assert.deepEqual(amounts(quoteGift(roses, 2)), [11_500, 288, 11_788])
    assert.equal(quoteGift(roses, 2).lines[0].label, "Red roses")
    assert.doesNotThrow(() => quoteGift(roses, MAX_GIFT_QUANTITY))
    assert.throws(() => quoteGift(roses, MAX_GIFT_QUANTITY + 1), MoneyError)
  })

  it("a booking is one visit at the offering's price", () => {
    assert.deepEqual(amounts(quoteBooking({ title: "Deep clean", price: eur(4500) })), [4500, 113, 4613])
  })

  it("a bill is the amount owed plus the fee", () => {
    assert.deepEqual(amounts(quoteBill(eur(4870))), [4870, 122, 4992])
  })
})

describe("previewQuantity", () => {
  it("shows 1 for anything that isn't a valid quantity yet", () => {
    assert.equal(previewQuantity(3), 3)
    assert.equal(previewQuantity(MAX_GIFT_QUANTITY), MAX_GIFT_QUANTITY)
    for (const bad of [0, -2, 2.5, Number.NaN, MAX_GIFT_QUANTITY + 1]) assert.equal(previewQuantity(bad), 1, String(bad))
  })
})
