import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { RECONCILIATION_LABELS, RECONCILIATION_PROBLEMS, reconcile, type LedgerView } from "./reconciliation"

const UNPAID = ["awaiting_payment", "payment_failed"]
const gift = (over: Partial<LedgerView> = {}): LedgerView => ({
  kind: "gift",
  status: "paid",
  unpaid: UNPAID,
  totalCents: 3599,
  fulfilmentStatus: "pending_acceptance",
  charges: [{ amountCents: 3599 }],
  refunds: [],
  ...over,
})

describe("reconcile", () => {
  it("an order that agrees with its ledger has no problems, paid or not", () => {
    assert.deepEqual(reconcile(gift()), [])
    assert.deepEqual(reconcile(gift({ status: "payment_failed", fulfilmentStatus: null, charges: [] })), [])
    assert.deepEqual(reconcile(gift({ status: "refunded", fulfilmentStatus: "cancelled", refundStatus: "refund_completed", refunds: [{ amountCents: 3599 }] })), [])
  })

  it("paid with no successful charge", () => {
    assert.deepEqual(reconcile(gift({ charges: [] })), ["paid_without_charge"])
    assert.deepEqual(reconcile({ ...gift({ charges: [] }), kind: "booking", status: "completed", fulfilmentStatus: undefined }), ["paid_without_charge"])
  })

  it("charged while the order still waits for payment", () => {
    assert.deepEqual(reconcile(gift({ status: "awaiting_payment", fulfilmentStatus: null })), ["charge_without_paid"])
    assert.deepEqual(reconcile({ ...gift({ status: "payment_failed" }), kind: "bill", fulfilmentStatus: undefined }), ["charge_without_paid"])
  })

  it("more than one successful charge", () => {
    assert.deepEqual(reconcile(gift({ charges: [{ amountCents: 3599 }, { amountCents: 3599 }] })), ["charged_twice"])
  })

  it("a charge for a different amount than the order's total", () => {
    assert.deepEqual(reconcile(gift({ charges: [{ amountCents: 3500 }] })), ["amount_mismatch"])
  })

  it("a refund recorded as done with no refund in the ledger", () => {
    assert.deepEqual(reconcile(gift({ status: "refunded", fulfilmentStatus: "cancelled", refundStatus: "refund_completed" })), ["refund_without_ledger"])
    // A refund still in progress or failed isn't expected in the ledger yet.
    assert.deepEqual(reconcile(gift({ fulfilmentStatus: "cancelled", refundStatus: "refund_pending" })), [])
    assert.deepEqual(reconcile(gift({ fulfilmentStatus: "cancelled", refundStatus: "refund_failed" })), [])
  })

  it("a paid gift whose delivery never started; bills and bookings have no delivery machine", () => {
    assert.deepEqual(reconcile(gift({ fulfilmentStatus: null })), ["paid_not_fulfilling"])
    assert.deepEqual(reconcile({ ...gift({ fulfilmentStatus: null }), kind: "bill" }), [])
  })

  it("reports every problem an order has", () => {
    assert.deepEqual(reconcile(gift({ fulfilmentStatus: null, charges: [{ amountCents: 1 }, { amountCents: 1 }] })), ["charged_twice", "paid_not_fulfilling"])
  })

  it("every problem has a title and says what to do", () => {
    for (const p of RECONCILIATION_PROBLEMS) {
      assert.ok(RECONCILIATION_LABELS[p].title.length > 0)
      assert.ok(RECONCILIATION_LABELS[p].action.length > 20)
    }
  })
})
