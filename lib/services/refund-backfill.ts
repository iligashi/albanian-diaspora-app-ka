// No "server-only" here: scripts/backfill-refunds.ts runs this outside Next.
import type { AnyBulkWriteOperation, Model, Types } from "mongoose"
import { isPositive } from "../domain/money"
import { refundOwed, type LedgerRow } from "../domain/refunds"
import { billMachine, bookingMachine, giftFulfilmentMachine, refundingStates, type Machine } from "../domain/workflow"
import { Bill, Booking, GiftOrder, Transaction, type SubjectKind } from "../models"

/**
 * Gives a refund status to orders that ended with a refund (cancelled, rejected,
 * declined, or a refunded bill) before refunds were tracked (task 25). From the ledger,
 * never by moving money:
 *
 * - Nothing left to refund: `refund_completed`. A gift still marked paid becomes
 *   refunded, as the payment machine would have done.
 * - Money still owed: `refund_failed`, so the order shows up in /admin/refunds, where
 *   support checks the provider and retries it, or refunds the customer another way.
 * - Never charged: left alone, and reported.
 *
 * Only touches orders without a refund status, so running it again changes nothing.
 */
export async function backfillRefunds({ apply }: { apply: boolean }) {
  const reports = []
  for (const { kind, model, field, machine } of KINDS) {
    const ended = await model
      .find({ [field]: { $in: refundingStates(machine) }, refundStatus: { $exists: false } })
      .select("_id reference paymentStatus")
      .lean<Ended[]>()
    const rows = await Transaction.find({ subjectKind: kind, subjectId: { $in: ended.map((o) => o._id) }, status: "succeeded" })
      .select("subjectId type amountCents currency")
      .sort({ createdAt: 1 })
      .lean()
    const ledger = new Map<string, LedgerRow[]>()
    for (const row of rows) ledger.set(row.subjectId.toString(), [...(ledger.get(row.subjectId.toString()) ?? []), row])

    const report = { model: model.modelName, completed: [] as string[], owed: [] as string[], neverCharged: [] as string[] }
    const updates = ended.flatMap((order): AnyBulkWriteOperation[] => {
      const left = refundOwed(ledger.get(order._id.toString()) ?? [])
      if (!left) {
        report.neverCharged.push(order.reference)
        return []
      }
      const filter = { _id: order._id, refundStatus: { $exists: false } }
      if (isPositive(left)) {
        report.owed.push(order.reference)
        return [{ updateOne: { filter, update: { $set: { refundStatus: "refund_failed", refundTries: 0, refundError: OWED_BEFORE } } } }]
      }
      report.completed.push(order.reference)
      const paidGift = kind === "gift" && order.paymentStatus === "paid"
      return [
        {
          updateOne: {
            filter: paidGift ? { ...filter, paymentStatus: "paid" } : filter,
            update: { $set: { refundStatus: "refund_completed", refundTries: 0, ...(paidGift && { paymentStatus: "refunded" }) } },
          },
        },
      ]
    })
    if (apply && updates.length) await model.bulkWrite(updates)
    reports.push(report)
  }
  return reports
}

export const OWED_BEFORE = "Owed since before refunds were tracked (task 25). Check the payment provider, then retry it or refund the customer another way."

type Ended = { _id: Types.ObjectId; reference: string; paymentStatus?: string }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const KINDS: Array<{ kind: SubjectKind; model: Model<any>; field: string; machine: Machine<string> }> = [
  { kind: "bill", model: Bill, field: "status", machine: billMachine as Machine<string> },
  { kind: "gift", model: GiftOrder, field: "fulfilmentStatus", machine: giftFulfilmentMachine as Machine<string> },
  { kind: "booking", model: Booking, field: "status", machine: bookingMachine as Machine<string> },
]
