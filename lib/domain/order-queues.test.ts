import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { ATTENTION_REASONS, attentionReason, ORDER_QUEUES, QUEUE_OF, responsibility, SUPPORT_TARGET_HOURS, supportTargets, type QueuedOrder } from "./order-queues"
import { FULFILMENT_STATUSES, GIFT_PAYMENT_STATUSES, REFUND_STATUSES } from "./workflow"

const at = (iso: string) => new Date(iso)
// Paid on Thursday 10 December for delivery on Monday 14 December (dates are stored at 12:00 UTC).
const paid = at("2026-12-10T08:00:00Z")
const order = (over: Partial<QueuedOrder> = {}): QueuedOrder => ({
  paymentStatus: "paid",
  fulfilmentStatus: "pending_acceptance",
  deliveryDate: at("2026-12-14T12:00:00Z"),
  createdAt: paid,
  events: [{ status: "paid", at: paid }],
  ...over,
})
/** 16:00 Kosovo time on the delivery day. */
const cutoff = at("2026-12-14T15:00:00Z")

describe("attentionReason and queues", () => {
  it("puts every reason in one queue, and leaves no queue empty", () => {
    assert.deepEqual(new Set(ATTENTION_REASONS.map((r) => QUEUE_OF[r])), new Set(ORDER_QUEUES))
  })

  it("flags a paid order its shop never got, but not an unpaid one", () => {
    assert.equal(attentionReason(order({ fulfilmentStatus: undefined }), undefined, paid), "not_sent")
    assert.equal(attentionReason(order({ fulfilmentStatus: undefined, paymentStatus: "awaiting_payment" }), undefined, paid), null)
  })

  it("puts a suspended shop before a reported problem, and leaves finished orders alone", () => {
    assert.equal(attentionReason(order({ fulfilmentStatus: "exception" }), {}, paid), "shop_suspended")
    assert.equal(attentionReason(order({ fulfilmentStatus: "exception" }), undefined, paid), "exception")
    assert.equal(attentionReason(order({ fulfilmentStatus: "delivered" }), {}, at("2027-01-01T00:00:00Z")), null)
  })
})

describe("responsibility", () => {
  it("gives every paid order that isn't finished an owner and a deadline, whatever its state", () => {
    let checked = 0
    for (const paymentStatus of GIFT_PAYMENT_STATUSES)
      for (const fulfilmentStatus of [undefined, ...FULFILMENT_STATUSES])
        for (const refundStatus of [undefined, ...REFUND_STATUSES])
          for (const inactiveShop of [undefined, {}, { since: at("2026-12-12T00:00:00Z") }])
            for (const taken of [true, false])
              for (const now of [paid, at("2026-12-20T00:00:00Z")]) {
                // Fulfilment only runs while an order is paid (lib/domain/workflow.ts).
                if (paymentStatus !== "paid" && fulfilmentStatus) continue
                const turn = responsibility(order({ paymentStatus, fulfilmentStatus, refundStatus }), { inactiveShop, taken, now })
                const unfinished = paymentStatus === "paid" && fulfilmentStatus !== "delivered"
                assert.equal(turn !== null, unfinished, `${paymentStatus} ${fulfilmentStatus}`)
                if (turn) assert.ok(!Number.isNaN(turn.by.getTime()))
                checked++
              }
    assert.ok(checked > 200)
  })

  it("is the shop's until a deadline passes, then support's", () => {
    const deadline = at("2026-12-10T20:00:00Z")
    assert.deepEqual(responsibility(order(), { taken: false, now: paid }), { with: "shop", task: "acceptance", by: deadline, overdue: false })
    assert.deepEqual(responsibility(order(), { taken: false, now: deadline }), { with: "support", task: "take", by: at("2026-12-10T22:00:00Z"), overdue: false })
  })

  it("asks for it to be taken, then settled, and says when either is overdue", () => {
    const reported = at("2026-12-14T10:00:00Z")
    const o = order({ fulfilmentStatus: "exception", events: [{ status: "paid", at: paid }, { status: "exception", at: at("2026-12-13T10:00:00Z") }, { status: "preparing", at: at("2026-12-13T12:00:00Z") }, { status: "exception", at: reported }] })
    assert.deepEqual(responsibility(o, { taken: false, now: reported }), { with: "support", task: "take", by: at("2026-12-14T12:00:00Z"), overdue: false }, "from the latest report")
    assert.equal(responsibility(o, { taken: false, now: at("2026-12-14T12:00:00Z") })?.overdue, true)
    assert.deepEqual(responsibility(o, { taken: true, now: at("2026-12-14T12:00:00Z") }), { with: "support", task: "settle", by: at("2026-12-15T10:00:00Z"), overdue: false })
  })
})

describe("supportTargets", () => {
  it("never asks for an order to be settled before it has to be taken", () => {
    for (const reason of ATTENTION_REASONS) {
      assert.ok(SUPPORT_TARGET_HOURS[reason].take <= SUPPORT_TARGET_HOURS[reason].settle, reason)
      for (const createdAt of [paid, at("2026-12-14T14:30:00Z"), at("2026-12-15T09:00:00Z")]) {
        const t = supportTargets(order({ createdAt, events: [] }), reason)
        assert.ok(t.since <= t.takeBy && t.takeBy <= t.settleBy, `${reason} ${createdAt.toISOString()}`)
      }
    }
  })

  it("is due at once when the gift isn't accepted on its delivery day, and settled while it can still go out", () => {
    // Paid on Sunday evening, so the shop had until 10:00 on Monday, the delivery day.
    const late = at("2026-12-13T22:00:00Z")
    const t = supportTargets(order({ createdAt: late, events: [{ status: "paid", at: late }] }), "not_accepted")
    assert.deepEqual(t, { since: at("2026-12-14T09:00:00Z"), takeBy: at("2026-12-14T09:00:00Z"), settleBy: cutoff })
  })

  it("counts a suspended shop from the suspension, or from payment if that came later", () => {
    const suspended = at("2026-12-11T09:00:00Z")
    assert.deepEqual(supportTargets(order(), "shop_suspended", { since: suspended }).since, suspended)
    assert.deepEqual(supportTargets(order(), "shop_suspended", { since: at("2026-12-01T00:00:00Z") }).since, paid)
    // Suspended the evening before delivery: 24 hours would be too late for the gift to go out.
    assert.deepEqual(supportTargets(order(), "shop_suspended", { since: at("2026-12-13T18:00:00Z") }).takeBy, cutoff)
  })
})
