import type { Model, Types } from "mongoose"
import { RECONCILE_GRACE_MS, RECONCILE_WINDOW_MS, RECONCILIATION_LABELS, reconcile, type LedgerView, type ReconciliationProblem } from "@/lib/domain/reconciliation"
import { billMachine, bookingMachine, giftPaymentMachine } from "@/lib/domain/workflow"
import { Bill, Booking, GiftOrder } from "@/lib/models"
import { notifyAdmins } from "./core"

export type ReconciliationFinding = {
  problem: ReconciliationProblem
  kind: LedgerView["kind"]
  id: string
  reference: string
  createdAt: Date
  href: string
}

type Source = {
  kind: LedgerView["kind"]
  model: Model<unknown>
  statusField: "paymentStatus" | "status"
  unpaid: readonly string[]
  href: (id: string, status: string) => string
}

const SOURCES: Source[] = [
  { kind: "gift", model: GiftOrder as unknown as Model<unknown>, statusField: "paymentStatus", unpaid: giftPaymentMachine.unpaid ?? [], href: (id) => `/admin/orders/${id}` },
  { kind: "booking", model: Booking as unknown as Model<unknown>, statusField: "status", unpaid: bookingMachine.unpaid ?? [], href: (id) => `/admin/bookings/${id}` },
  { kind: "bill", model: Bill as unknown as Model<unknown>, statusField: "status", unpaid: billMachine.unpaid ?? [], href: (_, status) => (status === "paid" ? "/admin/bills" : "/admin/bills?view=history") },
]

type Row = {
  _id: Types.ObjectId
  reference: string
  createdAt: Date
  status?: string
  totalCents: number
  refundStatus?: string
  fulfilmentStatus?: string
  ledger: { type: "charge" | "refund"; amountCents: number }[]
}

/**
 * Every order from the last RECONCILE_WINDOW_MS (and older than RECONCILE_GRACE_MS, so
 * checkouts still in flight aren't caught) whose status disagrees with its successful
 * ledger entries. One query per kind of order, each joining the ledger through its
 * `{ subjectKind, subjectId }` index. Read-only: it changes nothing.
 */
export async function findReconciliationProblems(now = new Date()): Promise<ReconciliationFinding[]> {
  const findings: ReconciliationFinding[] = []
  for (const source of SOURCES) {
    const rows = await source.model.aggregate<Row>([
      { $match: { createdAt: { $gte: new Date(now.getTime() - RECONCILE_WINDOW_MS), $lte: new Date(now.getTime() - RECONCILE_GRACE_MS) } } },
      {
        $lookup: {
          from: "transactions",
          let: { id: "$_id" },
          pipeline: [
            { $match: { $expr: { $and: [{ $eq: ["$subjectKind", source.kind] }, { $eq: ["$subjectId", "$$id"] }] }, status: "succeeded" } },
            { $project: { _id: 0, type: 1, amountCents: 1 } },
          ],
          as: "ledger",
        },
      },
      { $project: { reference: 1, createdAt: 1, status: "$" + source.statusField, totalCents: 1, refundStatus: 1, fulfilmentStatus: 1, ledger: 1 } },
    ])
    for (const row of rows) {
      // Orders from before the payment status existed are read by the metrics' legacy rules, not checked here.
      if (!row.status) continue
      const problems = reconcile({
        kind: source.kind,
        status: row.status,
        unpaid: source.unpaid,
        totalCents: row.totalCents,
        refundStatus: row.refundStatus,
        fulfilmentStatus: row.fulfilmentStatus,
        charges: row.ledger.filter((t) => t.type === "charge"),
        refunds: row.ledger.filter((t) => t.type === "refund"),
      })
      const id = row._id.toString()
      for (const problem of problems) findings.push({ problem, kind: source.kind, id, reference: row.reference, createdAt: row.createdAt, href: source.href(id, row.status) })
    }
  }
  return findings.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
}

/**
 * The scheduled job's step: finds the disagreements and tells support about each one,
 * once (the alert is keyed by problem and order, so later runs don't repeat it). It
 * never changes an order or the ledger: which side is wrong needs a person to check.
 */
export async function reconcileOrders(now = new Date()) {
  const findings = await findReconciliationProblems(now)
  for (const f of findings) {
    const label = RECONCILIATION_LABELS[f.problem]
    await notifyAdmins(`${label.title}: ${f.reference}`, label.action, `reconcile:${f.problem}:${f.kind}:${f.id}`, f.href)
  }
  const byProblem: Partial<Record<ReconciliationProblem, number>> = {}
  for (const f of findings) byProblem[f.problem] = (byProblem[f.problem] ?? 0) + 1
  return { problems: findings.length, ...byProblem }
}
