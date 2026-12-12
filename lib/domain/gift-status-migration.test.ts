import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { LEGACY_GIFT_STATUSES, splitLegacyGiftStatus } from "./gift-status-migration"
import { FULFILMENT_STATUSES, GIFT_PAYMENT_STATUSES } from "./workflow"

describe("splitLegacyGiftStatus", () => {
  it("maps every old status onto valid new ones", () => {
    for (const status of LEGACY_GIFT_STATUSES) {
      for (const refunded of [true, false]) {
        const split = splitLegacyGiftStatus(status, refunded)
        assert.ok(GIFT_PAYMENT_STATUSES.includes(split.paymentStatus), status)
        if (split.fulfilmentStatus) assert.ok(FULFILMENT_STATUSES.includes(split.fulfilmentStatus), status)
      }
    }
  })

  it("starts fulfilment only for paid orders", () => {
    assert.deepEqual(splitLegacyGiftStatus("awaiting_payment", false), { paymentStatus: "awaiting_payment" })
    assert.deepEqual(splitLegacyGiftStatus("payment_failed", false), { paymentStatus: "payment_failed" })
    assert.deepEqual(splitLegacyGiftStatus("placed", false), { paymentStatus: "paid", fulfilmentStatus: "pending_acceptance" })
    assert.deepEqual(splitLegacyGiftStatus("out_for_delivery", false), { paymentStatus: "paid", fulfilmentStatus: "dispatched" })
    assert.deepEqual(splitLegacyGiftStatus("delivered", false), { paymentStatus: "paid", fulfilmentStatus: "delivered" })
  })

  it("only calls an ended order refunded when the ledger shows the refund", () => {
    assert.deepEqual(splitLegacyGiftStatus("cancelled", true), { paymentStatus: "refunded", fulfilmentStatus: "cancelled" })
    assert.deepEqual(splitLegacyGiftStatus("rejected", false), { paymentStatus: "paid", fulfilmentStatus: "rejected" })
  })
})
