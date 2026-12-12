import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  assertTransition,
  availableActions,
  billMachine,
  bookingMachine,
  giftMachine,
  isTerminal,
  TransitionError,
} from "./workflow"

describe("gift order workflow", () => {
  it("lets the vendor walk an order from placed to delivered", () => {
    assertTransition(giftMachine, "placed", "accepted", "vendor")
    assertTransition(giftMachine, "accepted", "out_for_delivery", "vendor")
    assertTransition(giftMachine, "out_for_delivery", "delivered", "vendor", undefined, { delivery_proof: true })
  })

  it("refunds when a vendor rejects or a customer cancels", () => {
    assert.equal(assertTransition(giftMachine, "placed", "rejected", "vendor", "Out of stock").refunds, true)
    assert.equal(assertTransition(giftMachine, "placed", "cancelled", "customer").refunds, true)
  })

  it("stops customers from cancelling once the vendor has accepted", () => {
    assert.throws(() => assertTransition(giftMachine, "accepted", "cancelled", "customer"), TransitionError)
  })

  it("stops customers from marking their own order delivered", () => {
    assert.throws(() => assertTransition(giftMachine, "out_for_delivery", "delivered", "customer"), TransitionError)
  })

  it("only the system can confirm payment", () => {
    assert.throws(() => assertTransition(giftMachine, "awaiting_payment", "placed", "customer"), TransitionError)
    assertTransition(giftMachine, "awaiting_payment", "placed", "system")
  })
})

describe("reasons", () => {
  it("requires a reason when a shop rejects or support cancels", () => {
    assert.throws(() => assertTransition(giftMachine, "placed", "rejected", "vendor"), /reason/)
    assert.throws(() => assertTransition(giftMachine, "placed", "rejected", "vendor", "  x "), /reason/)
    assertTransition(giftMachine, "placed", "rejected", "vendor", "Out of stock")
    assert.throws(() => assertTransition(giftMachine, "accepted", "cancelled", "admin"), /reason/)
    assertTransition(giftMachine, "accepted", "cancelled", "admin", "Shop suspended")
    assert.throws(() => assertTransition(bookingMachine, "requested", "declined", "vendor"), /reason/)
    assert.throws(() => assertTransition(billMachine, "paid", "refunded", "admin"), /reason/)
  })

  it("doesn't ask customers why they cancel before the shop accepts", () => {
    assertTransition(giftMachine, "placed", "cancelled", "customer")
    assertTransition(bookingMachine, "requested", "cancelled", "customer")
  })

  it("tells the UI which actions need a reason", () => {
    const reject = availableActions(giftMachine, "placed", "vendor").find((a) => a.to === "rejected")
    assert.equal(reject?.requiresReason, true)
    const cancel = availableActions(giftMachine, "placed", "customer").find((a) => a.to === "cancelled")
    assert.equal(cancel?.requiresReason, undefined)
  })
})

describe("booking workflow", () => {
  it("offers the vendor confirm and decline on a new request", () => {
    const labels = availableActions(bookingMachine, "requested", "vendor").map((a) => a.to)
    assert.deepEqual(labels, ["confirmed", "declined"])
  })

  it("lets the customer cancel until work starts", () => {
    assertTransition(bookingMachine, "requested", "cancelled", "customer")
    assertTransition(bookingMachine, "confirmed", "cancelled", "customer")
    assert.throws(() => assertTransition(bookingMachine, "in_progress", "cancelled", "customer"), TransitionError)
  })

  it("lets only support cancel a job in progress, with a reason", () => {
    assert.throws(() => assertTransition(bookingMachine, "in_progress", "cancelled", "vendor"), TransitionError)
    assert.throws(() => assertTransition(bookingMachine, "in_progress", "cancelled", "admin"), /reason/)
    assert.equal(assertTransition(bookingMachine, "in_progress", "cancelled", "admin", "Provider suspended").refunds, true)
  })

  it("treats completed, declined and cancelled as final", () => {
    for (const s of ["completed", "declined", "cancelled"] as const) {
      assert.equal(isTerminal(bookingMachine, s), true)
      assert.equal(availableActions(bookingMachine, s, "vendor").length, 0)
    }
  })
})

describe("bill workflow", () => {
  it("only admins settle or refund a paid bill", () => {
    assertTransition(billMachine, "paid", "settled", "admin")
    assert.throws(() => assertTransition(billMachine, "paid", "settled", "customer"), TransitionError)
    assert.throws(() => assertTransition(billMachine, "paid", "settled", "vendor"), TransitionError)
  })

  it("never moves a settled bill again", () => {
    assert.equal(availableActions(billMachine, "settled", "admin").length, 0)
  })
})
