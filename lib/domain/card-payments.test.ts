import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { cardPaymentsMode } from "./card-payments"

describe("cardPaymentsMode", () => {
  it("allows the test provider outside production", () => {
    assert.equal(cardPaymentsMode({ provider: "test", nodeEnv: "development", allowTestInProduction: false }), "test")
    assert.equal(cardPaymentsMode({ provider: "test", nodeEnv: "test", allowTestInProduction: false }), "test")
  })

  it("refuses the test provider in production by default", () => {
    assert.equal(cardPaymentsMode({ provider: "test", nodeEnv: "production", allowTestInProduction: false }), "unavailable")
  })

  it("allows the test provider in production only when a demo deployment opts in", () => {
    assert.equal(cardPaymentsMode({ provider: "test", nodeEnv: "production", allowTestInProduction: true }), "test")
  })

  it("treats any real provider as live", () => {
    assert.equal(cardPaymentsMode({ provider: "stripe", nodeEnv: "production", allowTestInProduction: false }), "live")
  })
})
