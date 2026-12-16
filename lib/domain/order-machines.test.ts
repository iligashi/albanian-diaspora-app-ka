/**
 * The order state machines, tested exhaustively (roadmap task 15).
 *
 * Each table below is the specification, written out by hand: every transition
 * any actor may make. The tests try every (from, to, actor) combination, so a rule
 * added to or dropped from lib/domain/workflow.ts without updating this table
 * fails here, and a reviewer sees the change to the spec in the diff.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  assertTransition,
  billMachine,
  BILL_STATUSES,
  bookingMachine,
  BOOKING_STATUSES,
  FULFILMENT_STATUSES,
  giftFulfilmentMachine,
  GIFT_PAYMENT_STATUSES,
  giftPaymentMachine,
  refundMachine,
  REFUND_STATUSES,
  TransitionError,
  validateMachine,
  type Actor,
  type Guard,
  type GuardFacts,
  type Machine,
} from "./workflow"

const ACTORS: readonly Actor[] = ["customer", "vendor", "admin", "system"]

/**
 * One line per allowed transition: "from → to: actor [, actor]". `!reason` and `!refund` flag rules;
 * `!proof`, `!deliveryday` and `!visitday` name the guard the rule waits for.
 */
const GIFT_PAYMENT_SPEC = `
awaiting_payment → paid: system
awaiting_payment → payment_failed: system
payment_failed → paid: system
paid → refunded: system
`

const GIFT_FULFILMENT_SPEC = `
pending_acceptance → accepted: vendor
pending_acceptance → rejected: vendor !reason !refund
pending_acceptance → cancelled: customer !refund
pending_acceptance → cancelled: admin !reason !refund
accepted → preparing: vendor
accepted → exception: vendor, admin !reason
accepted → cancelled: admin !reason !refund
preparing → ready: vendor
preparing → exception: vendor, admin !reason
preparing → cancelled: admin !reason !refund
ready → dispatched: vendor !deliveryday
ready → exception: vendor, admin !reason
ready → cancelled: admin !reason !refund
dispatched → delivered: vendor !proof
dispatched → exception: vendor, admin !reason
exception → preparing: admin
exception → dispatched: admin
exception → delivered: admin !reason
exception → cancelled: admin !reason !refund
`

const BOOKING_SPEC = `
awaiting_payment → requested: system
awaiting_payment → payment_failed: system
payment_failed → requested: system
requested → confirmed: vendor
requested → declined: vendor !reason !refund
requested → cancelled: customer !refund
requested → cancelled: admin !reason !refund
confirmed → in_progress: vendor !visitday
confirmed → cancelled: customer !refund
confirmed → cancelled: admin !reason !refund
in_progress → completed: vendor
in_progress → cancelled: admin !reason !refund
`

const BILL_SPEC = `
awaiting_payment → paid: system
awaiting_payment → payment_failed: system
payment_failed → paid: system
paid → settled: admin
paid → refunded: admin !reason !refund
`

const REFUND_SPEC = `
refund_pending → refund_completed: system
refund_pending → refund_failed: system
refund_failed → refund_pending: admin !reason
`

type Rule = { reason: boolean; refund: boolean; guard?: Guard }

const GUARD_FLAGS: Record<string, Guard> = { "!proof": "delivery_proof", "!deliveryday": "delivery_day", "!visitday": "visit_day" }
/** Every guard met, so a test can take one away at a time. */
const ALL_FACTS: GuardFacts = { delivery_proof: true, delivery_day: true, visit_day: true }

function parseSpec(spec: string) {
  const rules = new Map<string, Rule>()
  for (const line of spec.trim().split("\n")) {
    const [, from, to, rest] = line.match(/^(\w+) → (\w+): (.+)$/)!
    const flags = rest.split(" ").filter((w) => w.startsWith("!"))
    const actors = rest.replace(/!\w+/g, "").split(",").map((a) => a.trim()).filter(Boolean)
    for (const actor of actors) {
      rules.set(`${from}|${to}|${actor}`, { reason: flags.includes("!reason"), refund: flags.includes("!refund"), guard: flags.map((f) => GUARD_FLAGS[f]).find(Boolean) })
    }
  }
  return rules
}

function checkAgainstSpec<S extends string>(machine: Machine<S>, states: readonly S[], spec: string) {
  const rules = parseSpec(spec)
  let allowed = 0
  for (const from of states) {
    for (const to of states) {
      for (const actor of ACTORS) {
        const rule = rules.get(`${from}|${to}|${actor}`)
        const where = `${machine.name}: ${actor} ${from} → ${to}`
        if (!rule) {
          // Refused whatever the caller supplies.
          assert.throws(() => assertTransition(machine, from, to, actor, "A long enough reason", { ...ALL_FACTS }), { name: "TransitionError", code: "not_allowed" }, where)
          continue
        }
        allowed++
        const t = assertTransition(machine, from, to, actor, "A long enough reason", { ...ALL_FACTS })
        assert.equal(Boolean(t.refunds), rule.refund, `${where}: refunds`)
        if (rule.reason) assert.throws(() => assertTransition(machine, from, to, actor, undefined, { ...ALL_FACTS }), { code: "reason_required" }, `${where}: reason`)
        else assert.doesNotThrow(() => assertTransition(machine, from, to, actor, undefined, { ...ALL_FACTS }), `${where}: no reason needed`)
        if (rule.guard) {
          const missing = { ...ALL_FACTS, [rule.guard]: false }
          assert.throws(() => assertTransition(machine, from, to, actor, "A long enough reason", missing), { code: "guard_failed" }, `${where}: ${rule.guard}`)
        } else assert.doesNotThrow(() => assertTransition(machine, from, to, actor, "A long enough reason", {}), `${where}: no guard`)
      }
    }
  }
  // Every spec line was exercised, so the spec can't list a status that doesn't exist.
  assert.equal(allowed, rules.size, `${machine.name}: every rule in the spec matched a real (from, to, actor)`)
}

describe("every (from, to, actor) matches the written spec", () => {
  it("gift payment", () => checkAgainstSpec(giftPaymentMachine, GIFT_PAYMENT_STATUSES, GIFT_PAYMENT_SPEC))
  it("gift fulfilment", () => checkAgainstSpec(giftFulfilmentMachine, FULFILMENT_STATUSES, GIFT_FULFILMENT_SPEC))
  it("bookings", () => checkAgainstSpec(bookingMachine, BOOKING_STATUSES, BOOKING_SPEC))
  it("bills", () => checkAgainstSpec(billMachine, BILL_STATUSES, BILL_SPEC))
  it("refunds", () => checkAgainstSpec(refundMachine, REFUND_STATUSES, REFUND_SPEC))
})

describe("the machines are structurally sound", () => {
  for (const machine of [giftPaymentMachine, giftFulfilmentMachine, bookingMachine, billMachine, refundMachine] as Machine<string>[]) {
    it(`${machine.name} has no problems`, () => assert.deepEqual(validateMachine(machine), []))
  }
})

describe("validateMachine catches broken machines", () => {
  const base = (): Machine<string> => ({
    key: "test",
    name: "test",
    initial: "new",
    unpaid: ["new"],
    terminal: ["done", "refunded"],
    transitions: {
      new: [{ to: "open", actors: ["system"] }],
      open: [
        { to: "done", actors: ["vendor"], label: "Finish" },
        { to: "refunded", actors: ["admin"], label: "Refund", refunds: true, requiresReason: true },
      ],
      done: [],
      refunded: [],
    },
  })
  const problems = (change: (m: Machine<string>) => void) => {
    const m = base()
    change(m)
    return validateMachine(m).join("\n")
  }

  it("accepts the valid base machine", () => assert.equal(problems(() => {}), ""))

  const cases: Array<[string, (m: Machine<string>) => void, RegExp]> = [
    ["a terminal state that can be reopened", (m) => (m.transitions.done = [{ to: "open", actors: ["admin"], label: "Reopen" }]), /terminal states can't be reopened/],
    ["a dead end that isn't terminal", (m) => (m.transitions.open = []), /no way out but isn't terminal/],
    ["a person confirming payment", (m) => (m.transitions.new = [{ to: "open", actors: ["customer"], label: "I paid" }]), /only the payment result/],
    ["a paid order becoming unpaid", (m) => (m.transitions.open = [...m.transitions.open, { to: "new", actors: ["admin"], label: "Back" }]), /can't become unpaid again/],
    ["a refund before payment", (m) => (m.transitions.new = [...m.transitions.new, { to: "refunded", actors: ["system"], refunds: true }]), /nothing to refund before payment/],
    [
      "a refund that doesn't end the order",
      (m) => ((m.transitions.open = [...m.transitions.open, { to: "held", actors: ["system"], refunds: true }]), (m.transitions.held = [{ to: "done", actors: ["system"] }])),
      /a refund must end the order/,
    ],
    ["a support refund without a reason", (m) => (m.transitions.open = [m.transitions.open[0], { to: "refunded", actors: ["admin"], label: "Refund", refunds: true }]), /must say why/],
    ["a button without a label", (m) => (m.transitions.open = [{ to: "done", actors: ["vendor"] }, m.transitions.open[1]]), /need a button label/],
    ["an unreachable state", (m) => (m.transitions.orphan = [{ to: "done", actors: ["admin"], label: "x" }]), /can't be reached/],
    ["a loop with no way to finish", (m) => ((m.transitions.loop = [{ to: "loop2", actors: ["vendor"], label: "x" }]), (m.transitions.loop2 = [{ to: "loop", actors: ["vendor"], label: "y" }])), /can never reach a terminal state/],
    ["a self-transition", (m) => (m.transitions.open = [...m.transitions.open, { to: "open", actors: ["vendor"], label: "Again" }]), /can't transition to itself/],
    ["a duplicate rule", (m) => (m.transitions.open = [...m.transitions.open, { to: "done", actors: ["vendor"], label: "Finish again" }]), /duplicate rule/],
  ]
  for (const [name, change, expected] of cases) {
    it(`rejects ${name}`, () => assert.match(problems(change), expected))
  }
})

describe("transition errors carry a stable code", () => {
  it("is a TransitionError with code and message", () => {
    try {
      assertTransition(giftFulfilmentMachine, "delivered", "cancelled", "admin", "Too late")
      assert.fail("should throw")
    } catch (error) {
      assert.ok(error instanceof TransitionError)
      assert.equal(error.code, "not_allowed")
      assert.match(error.message, /cannot move a gift fulfilment from "delivered"/)
    }
  })

  it("names the missing proof", () => {
    assert.throws(() => assertTransition(giftFulfilmentMachine, "dispatched", "delivered", "vendor"), { code: "guard_failed", message: /delivery photo/ })
  })
})

describe("the UI asks the machine which steps are possible", () => {
  it("hides Mark delivered until there is a photo, and says what's missing", async () => {
    const { availableActions, unmetGuards } = await import("./workflow")
    assert.deepEqual(
      availableActions(giftFulfilmentMachine, "dispatched", "vendor", { delivery_proof: false }).map((a) => a.to),
      ["exception"],
    )
    assert.deepEqual(unmetGuards(giftFulfilmentMachine, "dispatched", "vendor", {}), ["delivery_proof"])
    assert.deepEqual(
      availableActions(giftFulfilmentMachine, "dispatched", "vendor", { ...ALL_FACTS }).map((a) => a.to),
      ["delivered", "exception"],
    )
    assert.deepEqual(unmetGuards(giftFulfilmentMachine, "dispatched", "vendor", { ...ALL_FACTS }), [])
    assert.deepEqual(unmetGuards(giftFulfilmentMachine, "pending_acceptance", "vendor", {}), [])
  })
})
