import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { cardPaymentsMode } from "./card-payments"

const ELSEWHERE = ["development", "staging", "demo"] as const

describe("cardPaymentsMode", () => {
  it("takes simulated payments outside production", () => {
    for (const appEnv of ELSEWHERE) assert.equal(cardPaymentsMode({ appEnv, providerIsTest: true }), "test")
  })

  it("refuses simulated payments in production", () => {
    assert.equal(cardPaymentsMode({ appEnv: "production", providerIsTest: true }), "unavailable")
  })

  it("takes real payments in production only", () => {
    assert.equal(cardPaymentsMode({ appEnv: "production", providerIsTest: false }), "live")
    for (const appEnv of ELSEWHERE) assert.equal(cardPaymentsMode({ appEnv, providerIsTest: false }), "unavailable")
  })
})
