import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { money } from "./money"
import { refundOwed } from "./refunds"
import { billMachine, bookingMachine, giftFulfilmentMachine, giftPaymentMachine, refundingStates, type Machine } from "./workflow"

describe("refundOwed", () => {
  it("is null when nothing was charged", () => {
    assert.equal(refundOwed([]), null)
    assert.equal(refundOwed([{ type: "refund", amountCents: 500, currency: "EUR" }]), null)
  })

  it("is the charge less every refund of it", () => {
    assert.deepEqual(refundOwed([{ type: "charge", amountCents: 2_500, currency: "EUR" }]), money(2_500, "EUR"))
    const rows = [
      { type: "charge", amountCents: 2_500, currency: "EUR" },
      { type: "refund", amountCents: 1_000, currency: "EUR" },
    ]
    assert.deepEqual(refundOwed(rows), money(1_500, "EUR"))
    assert.deepEqual(refundOwed([...rows, { type: "refund", amountCents: 1_500, currency: "EUR" }]), money(0, "EUR"))
  })

  it("reads rows from before currencies were stored as the default", () => {
    assert.deepEqual(refundOwed([{ type: "charge", amountCents: 900 }, { type: "refund", amountCents: 400, currency: null }]), money(500, "EUR"))
  })

  it("refuses mixed or unknown currencies rather than guessing", () => {
    assert.throws(() => refundOwed([{ type: "charge", amountCents: 900, currency: "EUR" }, { type: "refund", amountCents: 400, currency: "USD" }]))
    assert.throws(() => refundOwed([{ type: "charge", amountCents: 900, currency: "XXX" }]))
  })
})

describe("refundingStates", () => {
  it("lists the states a refunding transition leads to", () => {
    assert.deepEqual(refundingStates(billMachine as Machine<string>), ["refunded"])
    assert.deepEqual(refundingStates(giftFulfilmentMachine as Machine<string>).sort(), ["cancelled", "rejected"])
    assert.deepEqual(refundingStates(bookingMachine as Machine<string>).sort(), ["cancelled", "declined"])
    assert.deepEqual(refundingStates(giftPaymentMachine as Machine<string>), [])
  })
})
