import "server-only"
import { missedDeadline, type Deadline } from "../domain/deadlines"
import { GiftOrder, Vendor } from "../models"
import { lateCandidates } from "./admin-orders"
import { notify, notifyAdmins } from "./core"
import { log } from "../log"

const WHAT_WAS_MISSED: Record<Deadline, string> = {
  acceptance: "hasn't been accepted by the shop in time",
  dispatch: "isn't out for delivery yet",
  delivery: "hasn't been marked delivered",
}

/** A run that claimed an alert but didn't finish (crash, failed write) is retried after this long. */
export const ALERT_RETRY_AFTER_MS = 10 * 60_000

/**
 * Alerts support about gift orders that have missed a fulfilment deadline
 * (lib/domain/deadlines.ts). Each (order, deadline) pair is recorded on the order,
 * and its alerts are claimed before sending and marked sent afterwards. So the job
 * is safe to run as often as you like and from several places at once, and an alert
 * that failed is sent by a later run instead of being lost. Each notice is also keyed
 * by (order, deadline), so a run that takes the claim over from one that stopped or
 * stalled after sending can't send it twice.
 *
 * It changes nothing else: missing a deadline never cancels or refunds an order on
 * its own (roadmap §4.3). Support picks it up from the "Needs attention" queue and
 * chases the shop, reports a problem, or cancels and refunds.
 */
export async function escalateMissedDeadlines(now = new Date()) {
  const candidates = await GiftOrder.find(lateCandidates(now))
    .select("reference vendor fulfilmentStatus deliveryDate createdAt events.status events.at escalations")
    .lean()

  let escalated = 0
  let failed = 0
  for (const order of candidates) {
    const deadline = missedDeadline(order, now)
    if (!deadline) continue
    const existing = order.escalations?.find((e) => e.deadline === deadline)
    if (existing?.notifiedAt) continue
    // Conditional on the step, so an order that moved on isn't flagged for a step it
    // left, and on no live claim, so concurrent runs alert once.
    const claimed = existing
      ? await GiftOrder.updateOne(
          {
            _id: order._id,
            fulfilmentStatus: order.fulfilmentStatus,
            escalations: { $elemMatch: { deadline, notifiedAt: { $exists: false }, alertingAt: { $lte: new Date(now.getTime() - ALERT_RETRY_AFTER_MS) } } },
          },
          { $set: { "escalations.$.alertingAt": now } },
        )
      : await GiftOrder.updateOne(
          { _id: order._id, fulfilmentStatus: order.fulfilmentStatus, "escalations.deadline": { $ne: deadline } },
          { $push: { escalations: { deadline, at: now, alertingAt: now } } },
        )
    if (claimed.modifiedCount === 0) continue

    try {
      await sendAlerts(order, deadline)
      await GiftOrder.updateOne({ _id: order._id, "escalations.deadline": deadline }, { $set: { "escalations.$.notifiedAt": new Date() } })
      escalated++
    } catch (error) {
      // Left claimed but not sent: a run after ALERT_RETRY_AFTER_MS tries again.
      failed++
      log.error("escalations", "alert failed", { order: order.reference, deadline, error })
    }
  }
  return { checked: candidates.length, escalated, failed }
}

async function sendAlerts(order: { _id: unknown; reference: string; vendor: unknown }, deadline: Deadline) {
  const key = `escalation:${order._id}:${deadline}`
  await notifyAdmins(`Late: ${order.reference}`, `This order ${WHAT_WAS_MISSED[deadline]}.`, key, `/admin/orders/${order._id}`)
  if (deadline === "acceptance") {
    const vendor = await Vendor.findById(order.vendor).select("user").lean()
    if (vendor) await notify(vendor.user, `Please answer ${order.reference}`, "The acceptance deadline has passed. Accept or reject the order so the family knows.", `/vendor/orders/${order._id}`, `${key}:vendor`)
  }
}
