import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CARD_OPTION_DETAIL, cardPaymentsMode, isSimulatedProvider, paymentCapabilities, type CardPayments } from "./card-payments"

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

describe("paymentCapabilities", () => {
  const MODES: CardPayments[] = ["live", "test", "unavailable"]
  const all = { wallets: true, bills: true }

  it("calls card payments live only when they are", () => {
    for (const mode of MODES) {
      const live = paymentCapabilities(mode, all).filter((r) => r.capability === "live")
      assert.equal(live.length > 0, mode === "live", mode)
    }
  })

  it("labels test-provider payments simulated, everywhere money moves by card", () => {
    const rows = paymentCapabilities("test", all)
    assert.deepEqual(
      rows.map((r) => [r.what, r.capability]),
      [
        ["Card payments at checkout", "simulated"],
        ["Refunds to card", "simulated"],
        ["Wallet top-ups", "simulated"],
        ["Paying bills to providers", "manual"],
      ],
    )
    for (const r of rows) assert.ok(r.detail.length > 0, r.what)
  })

  it("bills are paid to providers by hand, whatever the card mode", () => {
    for (const mode of MODES) assert.equal(paymentCapabilities(mode, all).find((r) => r.what === "Paying bills to providers")?.capability, "manual")
  })

  it("lists wallets and bills only while their feature is on", () => {
    assert.deepEqual(
      paymentCapabilities("test", { wallets: false, bills: false }).map((r) => r.what),
      ["Card payments at checkout", "Refunds to card"],
    )
  })

  it("the card choice at checkout promises a charge only when it's live", () => {
    for (const mode of MODES) assert.equal(/charged/i.test(CARD_OPTION_DETAIL[mode]), mode === "live", mode)
  })

  it("knows which providers move no money", () => {
    assert.equal(isSimulatedProvider("test"), true)
    assert.equal(isSimulatedProvider("paysera"), false)
  })
})
