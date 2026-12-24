/**
 * Cross-checks between orders and the payment ledger (roadmap DC-01). An order's own
 * status says what it thinks happened to its money; the ledger (`Transaction`) says
 * what the provider or wallet actually answered. They are written by different steps,
 * so a crash, a bug or a hand edit can leave them disagreeing. These rules name each
 * kind of disagreement; lib/services/reconciliation.ts finds and reports them.
 *
 * The ledger is the authority on money: a mismatch is fixed by bringing the order in
 * line with what was charged or refunded, never by writing a ledger entry to match.
 */

/** How long an order may be mid-way before a disagreement counts: checkout and the outbox finish well within it. */
export const RECONCILE_GRACE_MS = 60 * 60_000
/** How far back the checks look. Older problems were reported while they were in the window. */
export const RECONCILE_WINDOW_MS = 30 * 24 * 60 * 60_000

export const RECONCILIATION_PROBLEMS = [
  "paid_without_charge",
  "charge_without_paid",
  "charged_twice",
  "amount_mismatch",
  "refund_without_ledger",
  "paid_not_fulfilling",
] as const
export type ReconciliationProblem = (typeof RECONCILIATION_PROBLEMS)[number]

export const RECONCILIATION_LABELS: Record<ReconciliationProblem, { title: string; action: string }> = {
  paid_without_charge: {
    title: "Paid with no charge",
    action: "The order says it's paid but the ledger has no successful charge. Check the provider before the order goes any further.",
  },
  charge_without_paid: {
    title: "Charged but not paid",
    action: "The customer was charged but the order never moved on from payment. Move it on, or refund the charge.",
  },
  charged_twice: {
    title: "Charged more than once",
    action: "The ledger has more than one successful charge for this order. Refund the extra charge.",
  },
  amount_mismatch: {
    title: "Charged a different amount",
    action: "The successful charge doesn't match the order's total. Check which is right and refund any difference.",
  },
  refund_without_ledger: {
    title: "Refund missing from the ledger",
    action: "The order says its refund went through but the ledger has no successful refund. Check the provider.",
  },
  paid_not_fulfilling: {
    title: "Paid but never sent to the shop",
    action: "The gift is paid but its delivery never started, so the shop can't see it. Start it or cancel with a refund.",
  },
}

/** What support's "handled" note on the Problems page is recorded against. */
export function reconciliationKey(found: { problem: ReconciliationProblem; kind: string; id: string }) {
  return `reconcile:${found.problem}:${found.kind}:${found.id}`
}

/** An order as the checks see it, with its successful ledger entries. */
export type LedgerView = {
  kind: "gift" | "booking" | "bill"
  /** The order's payment status: `paymentStatus` on gift orders, `status` on bills and bookings. */
  status: string
  /** Statuses in which the order holds no money yet (the machine's `unpaid`). */
  unpaid: readonly string[]
  totalCents: number
  refundStatus?: string | null
  /** Gift orders only: the delivery machine's status, once it started. */
  fulfilmentStatus?: string | null
  charges: { amountCents: number }[]
  refunds: { amountCents: number }[]
}

/** Every disagreement between an order and its ledger entries; none when they agree. */
export function reconcile(order: LedgerView): ReconciliationProblem[] {
  const problems: ReconciliationProblem[] = []
  const paid = !order.unpaid.includes(order.status)
  const charged = order.charges.length

  if (paid && charged === 0) problems.push("paid_without_charge")
  if (!paid && charged > 0) problems.push("charge_without_paid")
  if (charged > 1) problems.push("charged_twice")
  if (charged === 1 && order.charges[0].amountCents !== order.totalCents) problems.push("amount_mismatch")
  if (order.refundStatus === "refund_completed" && order.refunds.length === 0) problems.push("refund_without_ledger")
  if (order.kind === "gift" && order.status === "paid" && !order.fulfilmentStatus) problems.push("paid_not_fulfilling")
  return problems
}
