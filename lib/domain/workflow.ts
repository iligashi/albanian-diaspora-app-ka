/**
 * Order lifecycles as explicit state machines.
 *
 * Every status change in the app goes through `assertTransition`, so the rules
 * for who may move an order where live in one place (and are unit tested),
 * instead of being scattered across route handlers.
 *
 * Each machine is checked when it is defined (`validateMachine`): a mistake in a
 * transition table fails at startup and in CI, not in front of a customer.
 * docs/architecture/state-machines.md is generated from these tables.
 */

export type Actor = "customer" | "vendor" | "admin" | "system"

/**
 * Facts the caller must establish before a transition is allowed. The machine
 * names the requirement; the service, which can see the database, supplies the fact.
 */
export const GUARDS = {
  /** Proof is what customers pay for: no photo, no "delivered". */
  delivery_proof: "Add at least one delivery photo before marking the order delivered.",
  /** A gift goes out on the day the family chose, so "on its way" is true when they read it. */
  delivery_day: "This gift can go out for delivery on its delivery day, not before.",
  /** A job starts on the day of the visit, so nobody is paid for a visit that hasn't happened. */
  visit_day: "You can start this job on the day of the visit, not before.",
} as const
export type Guard = keyof typeof GUARDS
export type GuardFacts = Partial<Record<Guard, boolean>>

type Transition<S extends string> = {
  to: S
  actors: readonly Actor[]
  /** Label for the button that performs this transition. */
  label?: string
  /** The customer's payment is refunded when this transition happens. */
  refunds?: boolean
  /** The actor must say why (shared with the customer and kept in the order history). */
  requiresReason?: boolean
  /** Facts that must hold, e.g. a delivery photo exists. */
  requires?: readonly Guard[]
}

/** Shortest reason accepted where one is required, so "x" or "." doesn't count. */
export const MIN_REASON_LENGTH = 3

export type Machine<S extends string> = {
  /** Stable id, recorded on each event so a timeline mixing machines can be told apart. */
  key: string
  name: string
  initial: S
  /**
   * States in which the customer hasn't paid yet. Only the system (acting on the
   * payment result) moves an order out of them, and nothing moves an order back in:
   * a browser redirect or a button can never mark an order paid. Absent on machines
   * that only start once the order is paid (gift fulfilment).
   */
  unpaid?: readonly S[]
  terminal: readonly S[]
  transitions: { [K in S]: readonly Transition<S>[] }
}

/** Structural rules every order machine must follow. Returns the problems found; empty means valid. */
export function validateMachine<S extends string>(machine: Machine<S>): string[] {
  const problems: string[] = []
  const states = Object.keys(machine.transitions) as S[]
  const known = new Set(states)
  const at = (from: S, t: Transition<S>) => `${machine.name}: ${from} → ${t.to} (${t.actors.join(", ")})`

  const unpaid: readonly S[] = machine.unpaid ?? []
  if (!known.has(machine.initial)) problems.push(`${machine.name}: initial state "${machine.initial}" is not a state`)
  if (machine.unpaid && !unpaid.includes(machine.initial)) problems.push(`${machine.name}: the initial state must be unpaid`)
  for (const s of [...unpaid, ...machine.terminal]) if (!known.has(s)) problems.push(`${machine.name}: "${s}" is not a state`)

  for (const from of states) {
    const out = machine.transitions[from]
    const terminal = machine.terminal.includes(from)
    if (terminal && out.length > 0) problems.push(`${machine.name}: terminal state "${from}" has transitions out; terminal states can't be reopened`)
    if (!terminal && out.length === 0) problems.push(`${machine.name}: "${from}" has no way out but isn't terminal`)
    const seen = new Set<string>()
    for (const t of out) {
      if (!known.has(t.to)) problems.push(`${at(from, t)}: unknown target`)
      if (t.to === from) problems.push(`${at(from, t)}: a state can't transition to itself`)
      if (t.actors.length === 0) problems.push(`${at(from, t)}: no actor may perform it`)
      for (const actor of t.actors) {
        const key = `${t.to}|${actor}`
        if (seen.has(key)) problems.push(`${at(from, t)}: duplicate rule for ${actor}`)
        seen.add(key)
      }
      const people = t.actors.filter((a) => a !== "system")
      if (people.length > 0 && !t.label) problems.push(`${at(from, t)}: people need a button label`)
      if (people.length === 0 && t.label) problems.push(`${at(from, t)}: only the system performs it, so it has no button`)
      if (unpaid.includes(from) && people.length > 0) problems.push(`${at(from, t)}: only the payment result may move an unpaid order`)
      if (!unpaid.includes(from) && unpaid.includes(t.to)) problems.push(`${at(from, t)}: a paid order can't become unpaid again`)
      if (t.refunds && unpaid.includes(from)) problems.push(`${at(from, t)}: nothing to refund before payment`)
      if (t.refunds && !machine.terminal.includes(t.to)) problems.push(`${at(from, t)}: a refund must end the order`)
      if (t.refunds && t.actors.some((a) => a === "vendor" || a === "admin") && !t.requiresReason) {
        problems.push(`${at(from, t)}: a shop or support refund must say why`)
      }
    }
  }

  // Every state is reachable from the initial one, and every state can still reach an end.
  const reachable = new Set<S>([machine.initial])
  const queue = [machine.initial]
  while (queue.length > 0) {
    for (const t of machine.transitions[queue.shift()!] ?? []) {
      if (reachable.has(t.to)) continue
      reachable.add(t.to)
      queue.push(t.to)
    }
  }
  for (const s of states) if (!reachable.has(s)) problems.push(`${machine.name}: "${s}" can't be reached from "${machine.initial}"`)
  const canFinish = new Set<S>(machine.terminal)
  let changed = true
  while (changed) {
    changed = false
    for (const s of states) {
      if (canFinish.has(s) || !machine.transitions[s].some((t) => canFinish.has(t.to))) continue
      canFinish.add(s)
      changed = true
    }
  }
  for (const s of states) if (!canFinish.has(s)) problems.push(`${machine.name}: "${s}" can never reach a terminal state`)
  return problems
}

function defineMachine<S extends string>(machine: Machine<S>) {
  const problems = validateMachine(machine)
  if (problems.length) throw new Error(`Invalid ${machine.name} state machine:\n- ${problems.join("\n- ")}`)
  return machine
}

export const BILL_STATUSES = ["awaiting_payment", "paid", "settled", "payment_failed", "refunded"] as const
export type BillStatus = (typeof BILL_STATUSES)[number]

export const billMachine = defineMachine<BillStatus>({
  key: "bill",
  name: "bill",
  initial: "awaiting_payment",
  unpaid: ["awaiting_payment", "payment_failed"],
  terminal: ["settled", "refunded"],
  transitions: {
    awaiting_payment: [
      { to: "paid", actors: ["system"] },
      { to: "payment_failed", actors: ["system"] },
    ],
    payment_failed: [{ to: "paid", actors: ["system"] }],
    // Operations pays the utility, then records the provider's receipt number.
    paid: [
      { to: "settled", actors: ["admin"], label: "Mark settled" },
      { to: "refunded", actors: ["admin"], label: "Refund", refunds: true, requiresReason: true },
    ],
    settled: [],
    refunded: [],
  },
})

/**
 * A gift order runs two machines side by side (roadmap §4.2 and §4.3): what happened
 * to the money, and what the shop is doing. They are separate fields on the order,
 * so "paid" is never inferred from a delivery step and a delivery step never
 * pretends to be a payment state.
 *
 * - Payment starts with the order. Only the system moves it, on the payment result
 *   or after a refund has gone through.
 * - Fulfilment starts when the payment succeeds (the same update sets both), and
 *   fulfilment changes only apply while the order is paid.
 */
export const GIFT_PAYMENT_STATUSES = ["awaiting_payment", "payment_failed", "paid", "refunded"] as const
export type GiftPaymentStatus = (typeof GIFT_PAYMENT_STATUSES)[number]

export const giftPaymentMachine = defineMachine<GiftPaymentStatus>({
  key: "gift_payment",
  name: "gift payment",
  initial: "awaiting_payment",
  unpaid: ["awaiting_payment", "payment_failed"],
  terminal: ["refunded"],
  transitions: {
    awaiting_payment: [
      { to: "paid", actors: ["system"] },
      { to: "payment_failed", actors: ["system"] },
    ],
    payment_failed: [{ to: "paid", actors: ["system"] }],
    // Recorded once the refund has actually gone through, never before.
    paid: [{ to: "refunded", actors: ["system"] }],
    refunded: [],
  },
})

export const FULFILMENT_STATUSES = [
  "pending_acceptance",
  "accepted",
  "preparing",
  "ready",
  "dispatched",
  "delivered",
  "rejected",
  "cancelled",
  "exception",
] as const
export type FulfilmentStatus = (typeof FULFILMENT_STATUSES)[number]

/** Shared by every step where something can go wrong; support decides what happens next. */
const REPORT_PROBLEM = { to: "exception", actors: ["vendor", "admin"], label: "Report a problem", requiresReason: true } as const
const SUPPORT_CANCEL = { to: "cancelled", actors: ["admin"], label: "Cancel order", refunds: true, requiresReason: true } as const

export const giftFulfilmentMachine = defineMachine<FulfilmentStatus>({
  key: "gift_fulfilment",
  name: "gift fulfilment",
  initial: "pending_acceptance",
  terminal: ["delivered", "rejected", "cancelled"],
  transitions: {
    pending_acceptance: [
      { to: "accepted", actors: ["vendor"], label: "Accept order" },
      { to: "rejected", actors: ["vendor"], label: "Reject", refunds: true, requiresReason: true },
      // Customers may change their mind before the shop accepts; support must always say why.
      { to: "cancelled", actors: ["customer"], label: "Cancel order", refunds: true },
      SUPPORT_CANCEL,
    ],
    accepted: [{ to: "preparing", actors: ["vendor"], label: "Start preparing" }, REPORT_PROBLEM, SUPPORT_CANCEL],
    preparing: [{ to: "ready", actors: ["vendor"], label: "Ready for delivery" }, REPORT_PROBLEM, SUPPORT_CANCEL],
    ready: [{ to: "dispatched", actors: ["vendor"], label: "Out for delivery", requires: ["delivery_day"] }, REPORT_PROBLEM, SUPPORT_CANCEL],
    dispatched: [{ to: "delivered", actors: ["vendor"], label: "Mark delivered", requires: ["delivery_proof"] }, REPORT_PROBLEM],
    // Only support moves an order out of an exception: back on track, cancelled and
    // refunded, or confirmed delivered without a photo (the authorised exception to
    // the proof rule, which needs a reason on the record).
    exception: [
      { to: "preparing", actors: ["admin"], label: "Back to preparing" },
      { to: "dispatched", actors: ["admin"], label: "Back out for delivery" },
      { to: "delivered", actors: ["admin"], label: "Confirm delivered", requiresReason: true },
      SUPPORT_CANCEL,
    ],
    delivered: [],
    rejected: [],
    cancelled: [],
  },
})

/** Steps at which the shop can add delivery photos: from acceptance on. */
export const GIFT_PROOF_STEPS = ["accepted", "preparing", "ready", "dispatched", "exception", "delivered"] as const satisfies readonly FulfilmentStatus[]

/** Fulfilment steps that are still in progress: the shop or support has something to do. */
export const OPEN_FULFILMENT = ["pending_acceptance", "accepted", "preparing", "ready", "dispatched", "exception"] as const satisfies readonly FulfilmentStatus[]

/**
 * The one status to show for a gift order: the payment state until it is paid, then
 * the fulfilment step. A refund shows as the step that caused it (rejected, cancelled).
 */
export function giftOrderStatus(order: { paymentStatus: GiftPaymentStatus; fulfilmentStatus?: FulfilmentStatus | null }): GiftPaymentStatus | FulfilmentStatus {
  return order.fulfilmentStatus ?? order.paymentStatus
}

export const BOOKING_STATUSES = [
  "awaiting_payment",
  "payment_failed",
  "requested",
  "confirmed",
  "in_progress",
  "completed",
  "declined",
  "cancelled",
] as const
export type BookingStatus = (typeof BOOKING_STATUSES)[number]

export const bookingMachine = defineMachine<BookingStatus>({
  key: "booking",
  name: "booking",
  initial: "awaiting_payment",
  unpaid: ["awaiting_payment", "payment_failed"],
  terminal: ["completed", "declined", "cancelled"],
  transitions: {
    awaiting_payment: [
      { to: "requested", actors: ["system"] },
      { to: "payment_failed", actors: ["system"] },
    ],
    payment_failed: [{ to: "requested", actors: ["system"] }],
    requested: [
      { to: "confirmed", actors: ["vendor"], label: "Confirm booking" },
      { to: "declined", actors: ["vendor"], label: "Decline", refunds: true, requiresReason: true },
      { to: "cancelled", actors: ["customer"], label: "Cancel booking", refunds: true },
      { to: "cancelled", actors: ["admin"], label: "Cancel booking", refunds: true, requiresReason: true },
    ],
    confirmed: [
      { to: "in_progress", actors: ["vendor"], label: "Start job", requires: ["visit_day"] },
      { to: "cancelled", actors: ["customer"], label: "Cancel booking", refunds: true },
      { to: "cancelled", actors: ["admin"], label: "Cancel booking", refunds: true, requiresReason: true },
    ],
    in_progress: [
      { to: "completed", actors: ["vendor"], label: "Mark completed" },
      // Support's way out when the provider can't finish, e.g. after a suspension.
      { to: "cancelled", actors: ["admin"], label: "Cancel booking", refunds: true, requiresReason: true },
    ],
    completed: [],
    declined: [],
    cancelled: [],
  },
})

/**
 * The refund an order owes once it was cancelled, rejected or declined (task 25). It
 * runs beside the order's own machine, in `refundStatus`, on bills, gift orders and
 * bookings alike:
 *
 * - The order change that refunds (a transition flagged `refunds`) opens it at
 *   `refund_pending`, in the same update, so a refund is owed exactly when the order
 *   ended. Nothing else opens one.
 * - Only the system completes or fails it: completed once the money is back with the
 *   customer, failed once its tries ran out (lib/services/refunds.ts). Until then a
 *   failed try is retried.
 * - Only support reopens a failed refund, saying why. Support may have refunded the
 *   customer another way meanwhile, so a failed refund is never retried by itself.
 */
export const REFUND_STATUSES = ["refund_pending", "refund_completed", "refund_failed"] as const
/** Tries a refund gets before it fails and support decides: the one right after the order ended, then retries. */
export const MAX_REFUND_TRIES = 3
export type RefundStatus = (typeof REFUND_STATUSES)[number]

export const refundMachine = defineMachine<RefundStatus>({
  key: "refund",
  name: "refund",
  initial: "refund_pending",
  terminal: ["refund_completed"],
  transitions: {
    refund_pending: [
      { to: "refund_completed", actors: ["system"] },
      { to: "refund_failed", actors: ["system"] },
    ],
    refund_failed: [{ to: "refund_pending", actors: ["admin"], label: "Retry refund", requiresReason: true }],
    refund_completed: [],
  },
})

/**
 * Bookings that hold their provider's date and time slot: from the moment the booking
 * is created (while it's being paid) until it ends. A failed payment, a decline or a
 * cancellation frees the slot. Enforced by a partial unique index (lib/models.ts).
 */
export const SLOT_HOLDING_BOOKING = ["awaiting_payment", "requested", "confirmed", "in_progress"] as const satisfies readonly BookingStatus[]

/** Happy-path steps shown in the progress tracker. */
export const GIFT_STEPS = [
  { status: "pending_acceptance", label: "Order placed" },
  { status: "accepted", label: "Accepted" },
  { status: "preparing", label: "Preparing" },
  { status: "ready", label: "Ready" },
  { status: "dispatched", label: "Out for delivery" },
  { status: "delivered", label: "Delivered" },
]

export const BOOKING_STEPS = [
  { status: "requested", label: "Requested" },
  { status: "confirmed", label: "Confirmed" },
  { status: "in_progress", label: "In progress" },
  { status: "completed", label: "Completed" },
]

/** Last happy-path status an order reached, used to draw progress for orders that ended early. */
export function lastProgressStatus(events: Array<{ status: string }>, steps: Array<{ status: string }>) {
  return [...events].reverse().find((e) => steps.some((s) => s.status === e.status))?.status ?? steps[0].status
}

/**
 * Why a transition was refused, as a stable code callers and clients can rely on
 * (the message is for people and may be reworded).
 */
export const TRANSITION_ERROR_CODES = ["not_allowed", "reason_required", "guard_failed", "stale_state"] as const
export type TransitionErrorCode = (typeof TRANSITION_ERROR_CODES)[number]

export class TransitionError extends Error {
  constructor(
    readonly code: TransitionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "TransitionError"
  }
}

export function findTransition<S extends string>(machine: Machine<S>, from: S, to: S, actor: Actor) {
  return machine.transitions[from]?.find((t) => t.to === to && t.actors.includes(actor))
}

/**
 * Checks the move is allowed for this actor, that a reason was given where the rule
 * demands one, and that the facts it requires hold. Throws a `TransitionError`.
 */
export function assertTransition<S extends string>(machine: Machine<S>, from: S, to: S, actor: Actor, note?: string, facts: GuardFacts = {}) {
  const transition = findTransition(machine, from, to, actor)
  // Usually a second click or an old tab: say so plainly instead of naming the rule.
  if (!transition && from === to) throw new TransitionError("not_allowed", `This ${machine.name} is already ${from.replace(/_/g, " ")}.`)
  if (!transition) {
    throw new TransitionError("not_allowed", `A ${actor} cannot move a ${machine.name} from "${from}" to "${to}".`)
  }
  if (transition.requiresReason && (note?.trim().length ?? 0) < MIN_REASON_LENGTH) {
    throw new TransitionError("reason_required", "Please give a short reason. It's shared with the customer.")
  }
  const unmet = transition.requires?.find((guard) => facts[guard] !== true)
  if (unmet) throw new TransitionError("guard_failed", GUARDS[unmet])
  return transition
}

/**
 * Transitions a given actor can trigger from the current status (drives the action
 * buttons in the UI). Pass `facts` to leave out the ones whose guards don't hold yet.
 */
export function availableActions<S extends string>(machine: Machine<S>, from: S, actor: Exclude<Actor, "system">, facts?: GuardFacts) {
  return machine.transitions[from].filter(
    (t) => t.actors.includes(actor) && t.label && (!facts || (t.requires ?? []).every((guard) => facts[guard] === true)),
  ) as Array<Transition<S> & { label: string }>
}

/** Guards that stop this actor's next steps from the current status, e.g. a missing delivery photo. */
export function unmetGuards<S extends string>(machine: Machine<S>, from: S, actor: Exclude<Actor, "system">, facts: GuardFacts): Guard[] {
  const guards = machine.transitions[from].filter((t) => t.actors.includes(actor)).flatMap((t) => t.requires ?? [])
  return [...new Set(guards)].filter((guard) => facts[guard] !== true)
}

/** States a refunding transition leads to (cancelled, rejected, …): an order in one owes a refund. */
export function refundingStates<S extends string>(machine: Machine<S>): S[] {
  const states = Object.values<readonly Transition<S>[]>(machine.transitions).flatMap((out) => out.filter((t) => t.refunds).map((t) => t.to))
  return [...new Set(states)]
}

export function isTerminal<S extends string>(machine: Machine<S>, status: S) {
  return machine.terminal.includes(status)
}

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger"

const TONES: Record<string, StatusTone> = {
  awaiting_payment: "warning",
  payment_failed: "danger",
  paid: "info",
  placed: "info",
  requested: "info",
  accepted: "info",
  confirmed: "info",
  out_for_delivery: "info",
  pending_acceptance: "warning",
  preparing: "info",
  ready: "info",
  dispatched: "info",
  exception: "danger",
  in_progress: "info",
  settled: "success",
  delivered: "success",
  completed: "success",
  refunded: "neutral",
  refund_pending: "warning",
  refund_completed: "success",
  refund_failed: "danger",
  rejected: "danger",
  declined: "danger",
  cancelled: "neutral",
  pending: "warning",
  approved: "success",
  suspended: "danger",
  active: "success",
  paused: "warning",
}

export function statusTone(status: string): StatusTone {
  return TONES[status] ?? "neutral"
}
