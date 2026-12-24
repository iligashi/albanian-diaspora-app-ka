import "server-only"
import { newEvent } from "../domain/outbox"
import { GiftOrder } from "../models"
import { UNSETTLED_GIFT } from "../queries"
import { activeAdminName } from "./admins"
import { AppError, newCorrelationId, notify } from "./core"
import { dispatchSoon, relaySoon } from "./outbox-relay"

/**
 * Which admin looks after a gift order (roadmap DC-05). Having one changes nothing about the
 * order: the shop still does its steps, and any admin can still act. It says who follows it
 * up, and with a problem, by when it must be settled (lib/domain/order-queues.ts).
 */

/**
 * Gives a paid, unfinished order to an admin, or to nobody. `from` is the owner the page
 * showed, so of two admins taking the same order only one gets it. A new owner who didn't
 * take it themselves is told, through the outbox. Returns the new owner's name.
 */
export async function assignGiftOrder(id: string, { from, to, by }: { from: string | null; to: string | null; by: string }, now = new Date()) {
  const owner = to ? await activeAdminName(to) : null
  if (to && !owner) throw new AppError("Choose an admin with an active account.")
  const tell = to !== null && to !== by && to !== from
  const assigned = newEvent({ type: "gift_order.assigned", producer: "orders", aggregate: { type: "gift_order", id }, correlationId: newCorrelationId(), data: { to } })
  const res = await GiftOrder.updateOne(
    { _id: id, ...UNSETTLED_GIFT, assignedTo: from },
    to ? { $set: { assignedTo: to, assignedAt: now }, ...(tell ? { $push: { outbox: assigned } } : {}) } : { $unset: { assignedTo: 1, assignedAt: 1 } },
  )
  if (res.matchedCount === 0) throw new AppError("This order is finished, or someone else changed who has it. Reload to see where it stands.")
  if (tell) {
    // Best effort, so they hear now; whatever fails here, the scheduled job retries. Neither throws.
    await relaySoon(GiftOrder, id)
    await dispatchSoon(GiftOrder, id)
  }
  return owner
}

/**
 * Tells an admin that another one gave them an order. Run by the outbox consumer of
 * `gift_order.assigned`, keyed by event. Skipped if the order has moved on since.
 */
export async function announceOrderAssignment(id: string, ownerId: string, eventId: string) {
  const order = await GiftOrder.findOne({ _id: id, ...UNSETTLED_GIFT, assignedTo: ownerId }).select("reference").lean()
  if (!order) return
  await notify(ownerId, `${order.reference} is yours`, "Another admin gave you this gift order to look after.", `/admin/orders/${id}`, `order-assigned:${eventId}`)
}
