import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  assertTransition,
  availableActions,
  billMachine,
  bookingMachine,
  FULFILMENT_STATUSES,
  giftFulfilmentMachine,
  giftOrderStatus,
  giftPaymentMachine,
  isTerminal,
  TransitionError,
} from "./workflow"

describe("gift order workflow", () => {
  const fulfil = giftFulfilmentMachine
  it("lets the vendor walk an order from acceptance to delivery", () => {
    assertTransition(fulfil, "pending_acceptance", "accepted", "vendor")
    assertTransition(fulfil, "accepted", "preparing", "vendor")
    assertTransition(fulfil, "preparing", "ready", "vendor")
    // Out for delivery only once the delivery day has come.
    assert.throws(() => assertTransition(fulfil, "ready", "dispatched", "vendor"), { code: "guard_failed" })
    assertTransition(fulfil, "ready", "dispatched", "vendor", undefined, { delivery_day: true })
    assertTransition(fulfil, "dispatched", "delivered", "vendor", undefined, { delivery_proof: true })
  })

  it("refunds when a vendor rejects or a customer cancels", () => {
    assert.equal(assertTransition(fulfil, "pending_acceptance", "rejected", "vendor", "Out of stock").refunds, true)
    assert.equal(assertTransition(fulfil, "pending_acceptance", "cancelled", "customer").refunds, true)
  })

  it("stops customers from cancelling once the vendor has accepted", () => {
    assert.throws(() => assertTransition(fulfil, "accepted", "cancelled", "customer"), TransitionError)
  })

  it("explains a repeated move, like a second cancel click, in plain words", () => {
    assert.throws(() => assertTransition(bookingMachine, "cancelled", "cancelled", "customer"), /^TransitionError: This booking is already cancelled\.$/)
    assert.throws(() => assertTransition(fulfil, "ready", "ready", "vendor"), /already ready/)
  })

  it("stops customers from marking their own order delivered", () => {
    assert.throws(() => assertTransition(fulfil, "dispatched", "delivered", "customer"), TransitionError)
  })

  it("only the system can confirm payment, and no one can move fulfilment back to unpaid", () => {
    assert.throws(() => assertTransition(giftPaymentMachine, "awaiting_payment", "paid", "customer"), TransitionError)
    assertTransition(giftPaymentMachine, "awaiting_payment", "paid", "system")
    assert.ok(!(FULFILMENT_STATUSES as readonly string[]).includes("awaiting_payment"))
  })

  it("lets support confirm delivery of an exception without a photo, but only with a reason", () => {
    assert.throws(() => assertTransition(fulfil, "exception", "delivered", "admin"), { code: "reason_required" })
    assertTransition(fulfil, "exception", "delivered", "admin", "Recipient confirmed by phone")
    assert.throws(() => assertTransition(fulfil, "exception", "delivered", "vendor", "Trust me"), { code: "not_allowed" })
  })

  it("shows the payment state until paid, then the fulfilment step", () => {
    assert.equal(giftOrderStatus({ paymentStatus: "awaiting_payment" }), "awaiting_payment")
    assert.equal(giftOrderStatus({ paymentStatus: "payment_failed", fulfilmentStatus: null }), "payment_failed")
    assert.equal(giftOrderStatus({ paymentStatus: "paid", fulfilmentStatus: "preparing" }), "preparing")
    assert.equal(giftOrderStatus({ paymentStatus: "refunded", fulfilmentStatus: "cancelled" }), "cancelled")
  })
})

describe("reasons", () => {
  it("requires a reason when a shop rejects or support cancels", () => {
    assert.throws(() => assertTransition(giftFulfilmentMachine, "pending_acceptance", "rejected", "vendor"), /reason/)
    assert.throws(() => assertTransition(giftFulfilmentMachine, "pending_acceptance", "rejected", "vendor", "  x "), /reason/)
    assertTransition(giftFulfilmentMachine, "pending_acceptance", "rejected", "vendor", "Out of stock")
    assert.throws(() => assertTransition(giftFulfilmentMachine, "accepted", "cancelled", "admin"), /reason/)
    assertTransition(giftFulfilmentMachine, "accepted", "cancelled", "admin", "Shop suspended")
    assert.throws(() => assertTransition(giftFulfilmentMachine, "ready", "exception", "vendor"), /reason/)
    assert.throws(() => assertTransition(bookingMachine, "requested", "declined", "vendor"), /reason/)
    assert.throws(() => assertTransition(billMachine, "paid", "refunded", "admin"), /reason/)
  })

  it("doesn't ask customers why they cancel before the shop accepts", () => {
    assertTransition(giftFulfilmentMachine, "pending_acceptance", "cancelled", "customer")
    assertTransition(bookingMachine, "requested", "cancelled", "customer")
  })

  it("tells the UI which actions need a reason", () => {
    const reject = availableActions(giftFulfilmentMachine, "pending_acceptance", "vendor").find((a) => a.to === "rejected")
    assert.equal(reject?.requiresReason, true)
    const cancel = availableActions(giftFulfilmentMachine, "pending_acceptance", "customer").find((a) => a.to === "cancelled")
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
